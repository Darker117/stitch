// The story's memory (side panel → Memory) — its Hindsight bank (`@shared/hindsight`, run by
// `engine/hindsight-run.ts`), laid out the way Hindsight's own model reads: the standing answers first (where things
// stand, the goal, the people, open threads, the world — each with its versions), the observations the memory has
// formed (each with its evidence — the facts and the words in the story they stand on — its proof count and how it
// changed), every fact in story order (the world's and the player's own, with when / where / who / why, what caused
// them and the passage they came from), the people, places and things it knows with how they connect, and Ask — a
// question answered from all of it, with what it cites. Everything can be edited, added or forgotten (edits are the
// user's from then on: never rewritten, never dropped as stale), and the foot says what's being remembered right now.
// The expand button opens the same memory wide.
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Box, Brain, ChevronDown, Ellipsis, Eye, Flag, History, Lightbulb, Link2, MapPin, Maximize2, MessageCircleQuestion, Network, Pencil, Plus, Quote, RefreshCw, Search, Settings2, Sparkles, Trash2, Users } from 'lucide-react'
import { nanoid } from 'nanoid'
import type { Adventure } from '@shared/types'
import { bankStats, modelTitle, PLAYER_ID, type EntityKind, type MemEntity, type MemFact, type MemModel, type MemObservation, type MemoryBank } from '@shared/hindsight'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented, SliderField } from '@/components/ui/controls'
import { Input, SearchField, Textarea } from '@/components/ui/input'
import { Loader } from '@/components/ui/loader'
import { Badge } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, Select } from '@/components/ui/overlay'
import { invoke, errorText } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { db, useDoc } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'
import { askMemory, editBank, embedChoice, loadBank, rebuildMemory, refreshModel, rememberAll, stopRemembering, useMemoryWork } from '../engine/hindsight-run'

type Tab = 'overview' | 'observations' | 'facts' | 'entities' | 'ask'

const fold = { initial: { height: 0, opacity: 0 }, animate: { height: 'auto', opacity: 1, transitionEnd: { overflow: 'visible' } }, exit: { height: 0, opacity: 0, overflow: 'hidden' }, transition: { duration: 0.24, ease } } as const

const KIND_ICON: Record<EntityKind, ReactNode> = { person: <Users />, place: <MapPin />, thing: <Box />, group: <Network />, idea: <Lightbulb /> }
const KIND_LABEL: Record<EntityKind, string> = { person: 'People', place: 'Places', thing: 'Things', group: 'Groups', idea: 'Ideas' }

/** "turn 12" — passages counted from 1. */
const turnLabel = (t: number): string => `passage ${t + 1}`

function ago(at: number): string {
  if (!at) return 'never'
  const s = Math.round((Date.now() - at) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return `${Math.round(s / 86400)} d ago`
}

/** A row's small round action. */
function RowAction({ label, onClick, children, danger }: { label: string; onClick?: () => void; children: ReactNode; danger?: boolean }): React.JSX.Element {
  return (
    <IconButton label={label} size="sm" onClick={onClick} className={cn('size-7 rounded-full border border-line max-md:size-9 [&_svg]:size-3.5', danger && 'hover:text-danger')}>
      {children}
    </IconButton>
  )
}

function EntityChip({ e, onClick }: { e: MemEntity | undefined; onClick?: () => void }): React.JSX.Element | null {
  if (!e) return null
  return (
    <button onClick={onClick} className="milled inline-flex max-w-[160px] items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] text-fg-2 transition hover:text-fg [&_svg]:size-3 [&_svg]:shrink-0 [&_svg]:text-fg-3">
      {KIND_ICON[e.kind]}
      <span className="truncate">{e.id === PLAYER_ID ? `${e.name} (you)` : e.name}</span>
    </button>
  )
}

/** Edit some text in place (the user's from then on). */
function InlineEdit({ value, onSave, onCancel, placeholder, rows = 3 }: { value: string; onSave: (v: string) => void; onCancel: () => void; placeholder?: string; rows?: number }): React.JSX.Element {
  const [text, setText] = useState(value)
  return (
    <div className="flex flex-col gap-2 pt-1">
      <Textarea value={text} onChange={(e) => setText(e.target.value)} minRows={rows} maxRows={14} placeholder={placeholder} aria-label={placeholder ?? 'Text'} autoFocus className="leading-relaxed" />
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" disabled={!text.trim()} onClick={() => onSave(text.trim())}>
          Save
        </Button>
      </div>
    </div>
  )
}

// ─── Overview: the standing answers ──────────────────────────────────────────

function ModelCard({ advId, m, busy }: { advId: string; m: MemModel; busy: boolean }): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const [versions, setVersions] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const icon = m.builtin === 'now' ? <Sparkles /> : m.builtin === 'goal' ? <Flag /> : m.builtin === 'people' ? <Users /> : m.builtin === 'threads' ? <Link2 /> : <MapPin />
  const refresh = async (): Promise<void> => {
    setRefreshing(true)
    try {
      await refreshModel(advId, m.id)
    } catch (err) {
      toast.error('Couldn’t rewrite it', errorText(err))
    } finally {
      setRefreshing(false)
    }
  }
  return (
    <div className="glass hairline rounded-2xl px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span className="text-accent [&_svg]:size-3.5">{icon}</span>
        <span className="flex-1 truncate text-[12.5px] font-semibold text-fg" title={m.question}>
          {modelTitle(m)}
        </span>
        {m.byUser && <Badge tone="outline">yours</Badge>}
        {m.stale && !m.byUser && (
          <span title="Part of what it stood on was undone, retried or edited: the narrator doesn’t read it until it’s rewritten (after the next turn, or Rewrite now).">
            <Badge tone="warning">being rewritten</Badge>
          </span>
        )}
        {(refreshing || busy) && <Loader size={14} />}
        <Menu
          align="end"
          trigger={
            <span>
              <IconButton label={`${modelTitle(m)} options`} size="sm" className="size-7 max-md:size-9">
                <Ellipsis className="size-3.5" />
              </IconButton>
            </span>
          }
        >
          <MenuItem icon={<Pencil />} onSelect={() => setEditing(true)}>
            Edit
          </MenuItem>
          <MenuItem icon={<RefreshCw />} disabled={refreshing || m.byUser} onSelect={() => void refresh()}>
            Rewrite from the memory now
          </MenuItem>
          {m.byUser && (
            <MenuItem icon={<RefreshCw />} onSelect={() => void editBank(advId, (b) => ({ ...b, models: b.models.map((x) => (x.id === m.id ? { ...x, byUser: false, seen: 0 } : x)) }))}>
              Let the memory keep it up to date
            </MenuItem>
          )}
          {m.history.length > 0 && (
            <MenuItem icon={<History />} onSelect={() => setVersions((v) => !v)}>
              {versions ? 'Hide' : 'Show'} earlier versions ({m.history.length})
            </MenuItem>
          )}
        </Menu>
      </div>
      {editing ? (
        <InlineEdit
          value={m.answer}
          placeholder={m.question}
          onCancel={() => setEditing(false)}
          onSave={(answer) => {
            setEditing(false)
            void editBank(advId, (b) => ({ ...b, models: b.models.map((x) => (x.id === m.id ? { ...x, answer, byUser: true, stale: undefined, history: x.answer ? [...x.history, { answer: x.answer, at: x.refreshedAt }] : x.history, refreshedAt: Date.now() } : x)) }))
          }}
        />
      ) : (
        <p className={cn('mt-1.5 text-[12.5px] leading-relaxed whitespace-pre-wrap', m.answer ? 'text-fg-2' : 'text-fg-3 italic')}>{m.answer || 'Not written yet — it’s written once the memory has something to say about it.'}</p>
      )}
      <div className="mt-1.5 flex items-center gap-1.5 text-[10.5px] text-fg-3">
        <span>{m.answer ? `Updated ${ago(m.refreshedAt)}` : m.question}</span>
        {m.history.length > 0 && <span>· version {m.history.length + 1}</span>}
        {m.sources.length > 0 && <span>· from {m.sources.length} memories</span>}
      </div>
      <AnimatePresence initial={false}>
        {versions && (
          <motion.div key="versions" {...fold} className="overflow-hidden">
            <div className="mt-2 flex flex-col gap-1.5 border-t border-line pt-2">
              {[...m.history].reverse().map((h, i) => (
                <div key={i} className="rounded-lg bg-white/[0.03] px-2.5 py-1.5">
                  <div className="text-[10px] text-fg-3">
                    Version {m.history.length - i} · {ago(h.at)}
                  </div>
                  <p className="text-[11.5px] leading-snug whitespace-pre-wrap text-fg-3">{h.answer}</p>
                </div>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function Overview({ adv, bank, wide }: { adv: Adventure; bank: MemoryBank; wide: boolean }): React.JSX.Element {
  const work = useMemoryWork((s) => s.work[adv.id])
  return (
    <div className={cn('grid gap-2', wide ? 'grid-cols-2' : 'grid-cols-1')}>
      {bank.models.map((m) => (
        <ModelCard key={m.id} advId={adv.id} m={m} busy={work?.stage === 'models'} />
      ))}
    </div>
  )
}

// ─── Observations ────────────────────────────────────────────────────────────

function ObservationRow({ adv, bank, o, onEntity }: { adv: Adventure; bank: MemoryBank; o: MemObservation; onEntity: (id: string) => void }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const evidence = o.facts.map((id) => bank.facts.find((f) => f.id === id)).filter((f): f is MemFact => !!f)
  return (
    <div className="group/o rounded-xl border border-line bg-white/[0.02] px-3 py-2">
      <div className="flex items-start gap-2">
        <button onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex-1 text-left">
          {editing ? null : <p className="text-[12.5px] leading-relaxed text-fg">{o.text}</p>}
        </button>
        {!editing && (
          <div className="flex shrink-0 gap-1 opacity-0 transition group-hover/o:opacity-100 max-md:opacity-100">
            <RowAction label="Edit" onClick={() => setEditing(true)}>
              <Pencil />
            </RowAction>
            <RowAction label="Forget" danger onClick={() => void editBank(adv.id, (b) => ({ ...b, observations: b.observations.filter((x) => x.id !== o.id) }))}>
              <Trash2 />
            </RowAction>
          </div>
        )}
      </div>
      {editing && (
        <InlineEdit
          value={o.text}
          onCancel={() => setEditing(false)}
          onSave={(text) => {
            setEditing(false)
            void editBank(adv.id, (b) => ({ ...b, observations: b.observations.map((x) => (x.id === o.id ? { ...x, text, byUser: true, history: [...x.history, { text: x.text, at: x.updatedAt, facts: x.facts, reason: 'Edited by you' }], updatedAt: Date.now(), vec: undefined } : x)) }))
          }}
        />
      )}
      <div className="mt-1.5 flex flex-wrap items-center gap-1">
        <Badge tone="accent">
          {o.proof} fact{o.proof === 1 ? '' : 's'}
        </Badge>
        {o.byUser && <Badge tone="outline">yours</Badge>}
        {o.history.length > 0 && <Badge>{o.history.length + 1} versions</Badge>}
        {o.entities.slice(0, 5).map((id) => (
          <EntityChip key={id} e={bank.entities.find((e) => e.id === id)} onClick={() => onEntity(id)} />
        ))}
        <button onClick={() => setOpen((v) => !v)} className="ml-auto flex items-center gap-0.5 text-[10.5px] text-fg-3 hover:text-fg-2">
          {open ? 'Less' : 'Evidence'}
          <ChevronDown className={cn('size-3 transition-transform', open && 'rotate-180')} />
        </button>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div key="ev" {...fold} className="overflow-hidden">
            <div className="mt-2 flex flex-col gap-1.5 border-t border-line pt-2">
              <div className="label-caps text-[9.5px]">What it stands on</div>
              {evidence.map((f) => (
                <div key={f.id} className="rounded-lg bg-white/[0.03] px-2.5 py-1.5">
                  <p className="text-[11.5px] leading-snug text-fg-2">{f.text}</p>
                  {f.quote && (
                    <p className="mt-1 flex gap-1 text-[11px] leading-snug text-fg-3 italic">
                      <Quote className="mt-0.5 size-3 shrink-0" />“{f.quote}”
                    </p>
                  )}
                  <div className="mt-0.5 text-[10px] text-fg-3">
                    {[f.when, turnLabel(f.turn)].filter(Boolean).join(' · ')}
                  </div>
                </div>
              ))}
              {!evidence.length && <p className="text-[11px] text-fg-3">{o.byUser ? 'Written by you.' : 'Its facts were forgotten.'}</p>}
              {o.history.length > 0 && (
                <>
                  <div className="label-caps mt-1 text-[9.5px]">How it changed</div>
                  {[...o.history].reverse().map((h, i) => (
                    <div key={i} className="rounded-lg border border-dashed border-line px-2.5 py-1.5">
                      <p className="text-[11.5px] leading-snug text-fg-3 line-through decoration-fg-3/40">{h.text}</p>
                      <div className="mt-0.5 text-[10px] text-fg-3">
                        {ago(h.at)}
                        {h.reason ? ` · ${h.reason}` : ''}
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function Observations({ adv, bank, onEntity, filter }: { adv: Adventure; bank: MemoryBank; onEntity: (id: string) => void; filter?: string }): React.JSX.Element {
  const [q, setQ] = useState('')
  const [adding, setAdding] = useState(false)
  const list = useMemo(() => {
    const t = q.trim().toLowerCase()
    return [...bank.observations].filter((o) => (!filter || o.entities.includes(filter)) && (!t || o.text.toLowerCase().includes(t))).sort((a, b) => b.updatedAt - a.updatedAt)
  }, [bank.observations, q, filter])
  return (
    <div className="flex flex-col gap-2">
      {!filter && (
        <div className="flex items-center gap-2">
          <SearchField value={q} onChange={setQ} placeholder="Search observations" className="flex-1" />
          <IconButton label="Add an observation" size="sm" onClick={() => setAdding(true)}>
            <Plus className="size-4" />
          </IconButton>
        </div>
      )}
      {adding && (
        <InlineEdit
          value=""
          placeholder="Something the story should always keep in mind…"
          onCancel={() => setAdding(false)}
          onSave={(text) => {
            setAdding(false)
            const turn = Math.max(0, adv.actions.length - 1)
            void editBank(adv.id, (b) => ({ ...b, observations: [...b.observations, { id: nanoid(8), text, entities: [], facts: [], proof: 0, history: [], from: turn, to: turn, at: Date.now(), updatedAt: Date.now(), byUser: true }] }))
          }}
        />
      )}
      {list.map((o) => (
        <ObservationRow key={o.id} adv={adv} bank={bank} o={o} onEntity={onEntity} />
      ))}
      {!list.length && <p className="px-1 py-3 text-center text-[12px] text-fg-3">{q ? 'Nothing matches.' : 'Observations form as the story goes: the memory merges related facts into beliefs that keep their evidence.'}</p>}
    </div>
  )
}

// ─── Facts ───────────────────────────────────────────────────────────────────

/**
 * Who knows a fact (the narrator keeps everyone else from acting on it): read with the fact, changeable here — the
 * player alone, everyone, or the people it names.
 */
function KnownTo({ adv, bank, f }: { adv: Adventure; bank: MemoryBank; f: MemFact }): React.JSX.Element | null {
  const name = (id: string): string | undefined => (id === PLAYER_ID ? 'you' : bank.entities.find((e) => e.id === id)?.name)
  const people = f.entities.filter((id) => id === PLAYER_ID || bank.entities.find((e) => e.id === id)?.kind === 'person')
  const label = f.common ? 'Everyone' : f.knownBy?.length ? (f.knownBy.length === 1 && f.knownBy[0] === PLAYER_ID ? 'Only you' : f.knownBy.map(name).filter(Boolean).join(', ')) : null
  if (!label && !people.length) return null
  const set = (p: Pick<MemFact, 'knownBy' | 'common'>): void =>
    void editBank(adv.id, (b) => ({ ...b, facts: b.facts.map((x) => (x.id === f.id ? { ...x, knownBy: p.knownBy, common: p.common, byUser: true } : x)) }))
  return (
    <div className="mt-1 flex items-center gap-1 text-[10.5px] leading-snug text-fg-3">
      <Eye className="size-3 shrink-0 text-accent" />
      <span>Known to: {label ?? 'not said'}</span>
      <Menu
        trigger={
          <button className="rounded px-1 text-[10px] underline-offset-2 hover:text-fg-2 hover:underline" aria-label="Change who knows this">
            change
          </button>
        }
      >
        <MenuItem onSelect={() => set({ knownBy: [PLAYER_ID], common: undefined })} description="A thought or a secret of yours: nobody else acts on it">
          Only you
        </MenuItem>
        {people.length > 0 && (
          <MenuItem onSelect={() => set({ knownBy: [...new Set(people)], common: undefined })} description={people.map(name).filter(Boolean).join(', ')}>
            The people in it
          </MenuItem>
        )}
        <MenuItem onSelect={() => set({ knownBy: undefined, common: true })} description="Common knowledge, or something anyone around could see">
          Everyone
        </MenuItem>
      </Menu>
    </div>
  )
}

function FactRow({ adv, bank, f, onEntity }: { adv: Adventure; bank: MemoryBank; f: MemFact; onEntity: (id: string) => void }): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const [quote, setQuote] = useState(false)
  const causes = (f.causes ?? []).map((id) => bank.facts.find((x) => x.id === id)).filter((x): x is MemFact => !!x)
  const meta = [f.when, f.where].filter(Boolean).join(' · ')
  return (
    <div className="group/f rounded-xl bg-white/[0.03] px-2.5 py-2">
      <div className="flex items-start gap-2">
        <span className={cn('mt-1.5 size-1.5 shrink-0 rounded-full', f.type === 'experience' ? 'bg-accent' : 'bg-fg-3')} title={f.type === 'experience' ? 'The player’s own' : 'The world'} />
        <div className="min-w-0 flex-1">
          {editing ? (
            <InlineEdit
              value={f.text}
              rows={2}
              onCancel={() => setEditing(false)}
              onSave={(text) => {
                setEditing(false)
                void editBank(adv.id, (b) => ({ ...b, facts: b.facts.map((x) => (x.id === f.id ? { ...x, text, byUser: true, vec: undefined } : x)), pending: b.pending.includes(f.id) ? b.pending : [...b.pending, f.id] }))
              }}
            />
          ) : (
            <p className="text-[12px] leading-relaxed text-fg">{f.text}</p>
          )}
          {meta && <div className="mt-0.5 text-[10.5px] text-fg-3">{meta}</div>}
          {(f.who || f.why) && (
            <div className="mt-0.5 text-[10.5px] leading-snug text-fg-3">
              {f.who && <span>Who: {f.who}. </span>}
              {f.why && <span>Why: {f.why}</span>}
            </div>
          )}
          {causes.map((c) => (
            <div key={c.id} className="mt-1 flex gap-1 text-[10.5px] leading-snug text-fg-3">
              <Link2 className="mt-0.5 size-3 shrink-0 text-accent" />
              <span>Because: {c.text}</span>
            </div>
          ))}
          <KnownTo adv={adv} bank={bank} f={f} />
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {f.entities.slice(0, 6).map((id) => (
              <EntityChip key={id} e={bank.entities.find((e) => e.id === id)} onClick={() => onEntity(id)} />
            ))}
            <span className="text-[10px] text-fg-3">
              {f.kind === 'state' ? 'lasting' : 'event'}
              {f.byUser ? ' · yours' : ''}
            </span>
            {f.quote && (
              <button onClick={() => setQuote((v) => !v)} className="text-[10px] text-fg-3 underline-offset-2 hover:text-fg-2 hover:underline">
                {quote ? 'hide the passage' : 'in the passage'}
              </button>
            )}
          </div>
          {quote && f.quote && <p className="mt-1 text-[11px] leading-snug text-fg-3 italic">“{f.quote}”</p>}
        </div>
        {!editing && (
          <div className="flex shrink-0 gap-1 opacity-0 transition group-hover/f:opacity-100 max-md:opacity-100">
            <RowAction label="Edit" onClick={() => setEditing(true)}>
              <Pencil />
            </RowAction>
            <RowAction label="Forget" danger onClick={() => void editBank(adv.id, (b) => ({ ...b, facts: b.facts.filter((x) => x.id !== f.id), pending: b.pending.filter((x) => x !== f.id), observations: b.observations.map((o) => (o.facts.includes(f.id) ? { ...o, facts: o.facts.filter((x) => x !== f.id) } : o)) }))}>
              <Trash2 />
            </RowAction>
          </div>
        )}
      </div>
    </div>
  )
}

function Facts({ adv, bank, onEntity, filter }: { adv: Adventure; bank: MemoryBank; onEntity: (id: string) => void; filter?: string }): React.JSX.Element {
  const [type, setType] = useState<'all' | 'world' | 'experience'>('all')
  const [q, setQ] = useState('')
  const [adding, setAdding] = useState(false)
  const [shown, setShown] = useState(60)
  const groups = useMemo(() => {
    const t = q.trim().toLowerCase()
    const list = bank.facts.filter((f) => (type === 'all' || f.type === type) && (!filter || f.entities.includes(filter)) && (!t || `${f.text} ${f.when ?? ''} ${f.where ?? ''}`.toLowerCase().includes(t)))
    const byTurn = new Map<number, MemFact[]>()
    for (const f of [...list].reverse()) byTurn.set(f.turn, [...(byTurn.get(f.turn) ?? []), f])
    return [...byTurn.entries()]
  }, [bank.facts, type, q, filter])
  let count = 0
  return (
    <div className="flex flex-col gap-2">
      {!filter && (
        <>
          <Segmented
            size="sm"
            className="w-full [&>button]:flex-auto [&>button]:justify-center"
            value={type}
            onChange={setType}
            items={[
              { value: 'all', label: 'All', count: bank.facts.length },
              { value: 'world', label: 'The world', count: bank.facts.filter((f) => f.type === 'world').length },
              { value: 'experience', label: 'The player', count: bank.facts.filter((f) => f.type === 'experience').length }
            ]}
          />
          <div className="flex items-center gap-2">
            <SearchField value={q} onChange={setQ} placeholder="Search facts" className="flex-1" />
            <IconButton label="Add a fact" size="sm" onClick={() => setAdding(true)}>
              <Plus className="size-4" />
            </IconButton>
          </div>
        </>
      )}
      {adding && (
        <InlineEdit
          value=""
          rows={2}
          placeholder="Something that’s true or happened in the story…"
          onCancel={() => setAdding(false)}
          onSave={(text) => {
            setAdding(false)
            const turn = Math.max(0, adv.actions.length - 1)
            const id = nanoid(8)
            void editBank(adv.id, (b) => ({ ...b, facts: [...b.facts, { id, text, kind: 'state', type: 'world', entities: [], turn, actionId: adv.actions[turn]?.id ?? '', sig: '', at: Date.now(), byUser: true }], pending: [...b.pending, id] }))
          }}
        />
      )}
      {groups.map(([turn, facts]) => {
        if (count >= shown) return null
        count += facts.length
        return (
          <div key={turn} className="flex flex-col gap-1">
            <div className="label-caps px-1 text-[9.5px]">
              {turnLabel(turn)}
              {facts[0]?.when ? ` · ${facts[0].when}` : ''}
            </div>
            {facts.map((f) => (
              <FactRow key={f.id} adv={adv} bank={bank} f={f} onEntity={onEntity} />
            ))}
          </div>
        )
      })}
      {count >= shown && (
        <Button size="sm" variant="ghost" onClick={() => setShown((n) => n + 80)}>
          Show older facts
        </Button>
      )}
      {!groups.length && <p className="px-1 py-3 text-center text-[12px] text-fg-3">{q || filter ? 'Nothing matches.' : 'Facts are read from the story a few passages behind the newest.'}</p>}
    </div>
  )
}

// ─── Entities ────────────────────────────────────────────────────────────────

/** How the people, places and things connect (they turn up in the same facts): the player in the middle, the most connected around. */
function Constellation({ bank, onEntity, selected }: { bank: MemoryBank; onEntity: (id: string) => void; selected?: string }): React.JSX.Element | null {
  const data = useMemo(() => {
    const count = new Map<string, number>()
    const pair = new Map<string, number>()
    for (const f of bank.facts) {
      for (const e of f.entities) count.set(e, (count.get(e) ?? 0) + 1)
      const es = [...new Set(f.entities)]
      for (let i = 0; i < es.length; i++) for (let j = i + 1; j < es.length; j++) pair.set([es[i], es[j]].sort().join('|'), (pair.get([es[i], es[j]].sort().join('|')) ?? 0) + 1)
    }
    const center = selected ?? (count.has(PLAYER_ID) ? PLAYER_ID : [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0])
    if (!center) return null
    const around = [...count.entries()]
      .filter(([id]) => id !== center)
      .sort((a, b) => (pair.get([center, b[0]].sort().join('|')) ?? 0) - (pair.get([center, a[0]].sort().join('|')) ?? 0) || b[1] - a[1])
      .slice(0, 12)
      .map(([id]) => id)
    return { center, around, pair, count }
  }, [bank.facts, selected])
  if (!data) return null
  const W = 320
  const H = 200
  const cx = W / 2
  const cy = H / 2
  const pos = data.around.map((id, i) => {
    const a = (i / data.around.length) * Math.PI * 2 - Math.PI / 2
    const r = i % 2 ? 78 : 64
    return { id, x: cx + Math.cos(a) * r * 1.45, y: cy + Math.sin(a) * r }
  })
  const name = (id: string): string => {
    const e = bank.entities.find((x) => x.id === id)
    return e ? (e.id === PLAYER_ID ? 'You' : e.name) : '?'
  }
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="milled mx-auto h-auto max-h-[300px] w-full max-w-[520px] rounded-2xl" role="img" aria-label="How the people, places and things connect">
      {pos.map((p) => {
        const w = data.pair.get([data.center, p.id].sort().join('|')) ?? 0
        return <line key={`l${p.id}`} x1={cx} y1={cy} x2={p.x} y2={p.y} stroke="var(--accent)" strokeOpacity={w ? Math.min(0.85, 0.2 + w * 0.12) : 0.08} strokeWidth={w ? Math.min(3, 0.8 + w * 0.3) : 0.6} />
      })}
      {pos.map((p) => (
        <g key={p.id} className="cursor-pointer" onClick={() => onEntity(p.id)}>
          <circle cx={p.x} cy={p.y} r={Math.min(9, 3.5 + (data.count.get(p.id) ?? 0) * 0.4)} fill="var(--accent-2)" fillOpacity={0.75} />
          <text x={p.x} y={p.y + 17} textAnchor="middle" fontSize={9} fill="var(--fg-2)">
            {name(p.id).length > 18 ? `${name(p.id).slice(0, 17)}…` : name(p.id)}
          </text>
        </g>
      ))}
      <circle cx={cx} cy={cy} r={12} fill="var(--accent)" />
      <text x={cx} y={cy + 25} textAnchor="middle" fontSize={10} fontWeight={600} fill="var(--fg)">
        {name(data.center).slice(0, 16)}
      </text>
    </svg>
  )
}

function EntityDetail({ adv, bank, e, onEntity, onBack }: { adv: Adventure; bank: MemoryBank; e: MemEntity; onEntity: (id: string) => void; onBack: () => void }): React.JSX.Element {
  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState(e.name)
  const [merge, setMerge] = useState('')
  const others = bank.entities.filter((x) => x.id !== e.id && x.kind === e.kind)
  const doMerge = (into: string): void => {
    if (!into) return
    void editBank(adv.id, (b) => {
      const target = b.entities.find((x) => x.id === into)
      if (!target) return b
      const swap = (ids: string[]): string[] => [...new Set(ids.map((id) => (id === e.id ? into : id)))]
      return {
        ...b,
        entities: b.entities.filter((x) => x.id !== e.id).map((x) => (x.id === into ? { ...x, aliases: [...new Set([...x.aliases, e.name, ...e.aliases])] } : x)),
        facts: b.facts.map((f) => (f.entities.includes(e.id) ? { ...f, entities: swap(f.entities) } : f)),
        observations: b.observations.map((o) => (o.entities.includes(e.id) ? { ...o, entities: swap(o.entities) } : o))
      }
    })
    onEntity(into)
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Button size="xs" variant="ghost" onClick={onBack}>
          ← All
        </Button>
        <span className="text-accent [&_svg]:size-4">{KIND_ICON[e.kind]}</span>
        {renaming ? (
          <Input
            value={name}
            onChange={(ev) => setName(ev.target.value)}
            aria-label="Name"
            autoFocus
            className="flex-1"
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' && name.trim()) {
                setRenaming(false)
                void editBank(adv.id, (b) => ({ ...b, entities: b.entities.map((x) => (x.id === e.id ? { ...x, name: name.trim(), aliases: [...new Set([...x.aliases, x.name])] } : x)) }))
              }
              if (ev.key === 'Escape') setRenaming(false)
            }}
          />
        ) : (
          <span className="flex-1 truncate text-[14px] font-semibold text-fg">{e.id === PLAYER_ID ? `${e.name} (you)` : e.name}</span>
        )}
        <Menu
          align="end"
          trigger={
            <span>
              <IconButton label={`${e.name} options`} size="sm">
                <Ellipsis className="size-4" />
              </IconButton>
            </span>
          }
        >
          <MenuItem icon={<Pencil />} onSelect={() => setRenaming(true)}>
            Rename
          </MenuItem>
          {(['person', 'place', 'thing', 'group', 'idea'] as EntityKind[])
            .filter((k) => k !== e.kind)
            .map((k) => (
              <MenuItem key={k} icon={KIND_ICON[k]} onSelect={() => void editBank(adv.id, (b) => ({ ...b, entities: b.entities.map((x) => (x.id === e.id ? { ...x, kind: k } : x)) }))}>
                It’s {k === 'idea' ? 'an idea' : `a ${k}`}
              </MenuItem>
            ))}
        </Menu>
      </div>
      {e.aliases.length > 0 && <p className="px-1 text-[11px] text-fg-3">Also: {e.aliases.join(', ')}</p>}
      {e.id !== PLAYER_ID && others.length > 0 && (
        <div className="flex items-center gap-2">
          <Select
            value={merge}
            onChange={(v: string) => setMerge(v)}
            placeholder="Same as… (merge)"
            options={others.map((o) => ({ value: o.id, label: o.name }))}
            className="flex-1"
          />
          <Button size="sm" variant="glass" disabled={!merge} onClick={() => doMerge(merge)}>
            Merge
          </Button>
        </div>
      )}
      <Constellation bank={bank} onEntity={onEntity} selected={e.id} />
      <div className="label-caps mt-1 px-1 text-[9.5px]">Observations</div>
      <Observations adv={adv} bank={bank} onEntity={onEntity} filter={e.id} />
      <div className="label-caps mt-1 px-1 text-[9.5px]">Facts</div>
      <Facts adv={adv} bank={bank} onEntity={onEntity} filter={e.id} />
    </div>
  )
}

function Entities({ adv, bank, focus, setFocus }: { adv: Adventure; bank: MemoryBank; focus?: string; setFocus: (id?: string) => void }): React.JSX.Element {
  const [kind, setKind] = useState<EntityKind | 'all'>('all')
  const [q, setQ] = useState('')
  const counts = useMemo(() => {
    const m = new Map<string, number>()
    for (const f of bank.facts) for (const e of f.entities) m.set(e, (m.get(e) ?? 0) + 1)
    return m
  }, [bank.facts])
  const e = focus ? bank.entities.find((x) => x.id === focus) : undefined
  if (e) return <EntityDetail adv={adv} bank={bank} e={e} onEntity={(id) => setFocus(id)} onBack={() => setFocus(undefined)} />
  const t = q.trim().toLowerCase()
  const list = bank.entities.filter((x) => (kind === 'all' || x.kind === kind) && (!t || [x.name, ...x.aliases].some((n) => n.toLowerCase().includes(t)))).sort((a, b) => (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0))
  const kinds = (['person', 'place', 'thing', 'group', 'idea'] as EntityKind[]).filter((k) => bank.entities.some((x) => x.kind === k))
  return (
    <div className="flex flex-col gap-2">
      <Constellation bank={bank} onEntity={(id) => setFocus(id)} />
      <div className="flex flex-wrap gap-1">
        {(['all', ...kinds] as const).map((k) => (
          <button key={k} onClick={() => setKind(k)} data-on={kind === k || undefined} className={cn('clay-ghost flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] [&_svg]:size-3', kind === k ? 'text-fg glow-accent' : 'text-fg-3')}>
            {k !== 'all' && KIND_ICON[k]}
            {k === 'all' ? `All ${bank.entities.length}` : `${KIND_LABEL[k]} ${bank.entities.filter((x) => x.kind === k).length}`}
          </button>
        ))}
      </div>
      <SearchField value={q} onChange={setQ} placeholder="Search people, places, things" />
      <div className="flex flex-col gap-1">
        {list.map((x) => (
          <button key={x.id} onClick={() => setFocus(x.id)} className="flex items-center gap-2 rounded-xl bg-white/[0.03] px-2.5 py-2 text-left transition hover:bg-white/[0.06]">
            <span className="text-fg-3 [&_svg]:size-3.5">{KIND_ICON[x.kind]}</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[12.5px] text-fg">{x.id === PLAYER_ID ? `${x.name} (you)` : x.name}</span>
              {x.aliases.length > 0 && <span className="block truncate text-[10.5px] text-fg-3">{x.aliases.join(', ')}</span>}
            </span>
            <span className="text-[10.5px] text-fg-3 tabular-nums">
              {counts.get(x.id) ?? 0} fact{(counts.get(x.id) ?? 0) === 1 ? '' : 's'} · {bank.observations.filter((o) => o.entities.includes(x.id)).length} obs.
            </span>
          </button>
        ))}
        {!list.length && <p className="px-1 py-3 text-center text-[12px] text-fg-3">{q ? 'Nobody matches.' : 'The people, places and things the story names show up here.'}</p>}
      </div>
    </div>
  )
}

// ─── Ask (reflect) ───────────────────────────────────────────────────────────

function Ask({ adv, bank }: { adv: Adventure; bank: MemoryBank }): React.JSX.Element {
  const [q, setQ] = useState('')
  const [busy, setBusy] = useState(false)
  const [answer, setAnswer] = useState<{ question: string; answer: string; cites: string[] } | null>(null)
  const ask = async (): Promise<void> => {
    const question = q.trim()
    if (!question || busy) return
    setBusy(true)
    try {
      const r = await askMemory(adv.id, question)
      setAnswer({ question, ...r })
    } catch (err) {
      toast.error('The memory couldn’t answer', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  const cited = (answer?.cites ?? []).map((id) => bank.facts.find((f) => f.id === id) ?? bank.observations.find((o) => o.id === id) ?? bank.models.find((m) => m.id === id))
  return (
    <div className="flex flex-col gap-2">
      <Textarea
        value={q}
        onChange={(e) => setQ(e.target.value)}
        minRows={2}
        maxRows={6}
        placeholder="Ask the memory — “What does Kael know about the key?”, “Why does Mira distrust me?”"
        aria-label="Question for the memory"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            void ask()
          }
        }}
      />
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[10.5px] leading-snug text-fg-3">Answered from all of it — the standing answers, the observations and the facts — and it says what it used.</span>
        <Button size="sm" variant="primary" disabled={!q.trim() || busy} onClick={() => void ask()}>
          {busy ? <Loader size={14} /> : <MessageCircleQuestion className="size-3.5" />}
          Ask
        </Button>
      </div>
      {answer && (
        <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25, ease }} className="glass hairline rounded-2xl px-3 py-2.5">
          <div className="text-[10.5px] text-fg-3">{answer.question}</div>
          <p className="mt-1 font-serif text-[13px] leading-relaxed whitespace-pre-wrap text-fg">{answer.answer.replace(/\s*\[[^\]\s]+\]/g, '')}</p>
          {cited.length > 0 && (
            <div className="mt-2 flex flex-col gap-1 border-t border-line pt-2">
              <div className="label-caps text-[9.5px]">It used</div>
              {cited.map((c, i) =>
                c ? (
                  <div key={i} className="rounded-lg bg-white/[0.03] px-2.5 py-1.5 text-[11.5px] leading-snug text-fg-2">
                    {'question' in c ? `${modelTitle(c)}: ${c.answer.slice(0, 220)}` : c.text}
                  </div>
                ) : null
              )}
            </div>
          )}
        </motion.div>
      )}
    </div>
  )
}

// ─── The bank's settings ─────────────────────────────────────────────────────

function BankSettings({ adv, bank, open, onOpenChange }: { adv: Adventure; bank: MemoryBank; open: boolean; onOpenChange: (v: boolean) => void }): React.JSX.Element {
  const [mission, setMission] = useState(bank.mission ?? '')
  const [models, setModels] = useState<{ connectorId: string; model: string; name: string; local: boolean }[]>([])
  const [auto, setAuto] = useState<string>('')
  const memoryEmbed = useSettings((s) => s.settings?.stories?.memoryEmbed)
  useEffect(() => {
    if (!open) return
    setMission(bank.mission ?? '')
    void invoke('llm:embedModels')
      .then(setModels)
      .catch(() => setModels([]))
    void embedChoice().then((p) => setAuto(p ? p.model : ''))
  }, [open])
  const value = memoryEmbed === null ? 'off' : memoryEmbed ? `${memoryEmbed.connectorId}::${memoryEmbed.model}` : 'auto'
  const setEmbed = (v: string): void => {
    const [connectorId, model] = v.split('::')
    void useSettings.getState().update({ stories: { ...useSettings.getState().settings?.stories, memoryEmbed: v === 'off' ? null : v === 'auto' ? undefined : { connectorId, model } } })
  }
  const d = bank.disposition
  const setD = (k: keyof typeof d, n: number): void => void editBank(adv.id, (b) => ({ ...b, disposition: { ...b.disposition, [k]: n } }))
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="This story’s memory" description="How it remembers, and how it reasons when you ask it something." width={500}>
      <div className="flex flex-col gap-4 px-5 py-4">
        <div className="flex flex-col gap-1.5">
          <span className="label-caps">Mission</span>
          <Textarea value={mission} onChange={(e) => setMission(e.target.value)} onBlur={() => void editBank(adv.id, (b) => ({ ...b, mission: mission.trim() || undefined }))} minRows={2} maxRows={6} placeholder="What this memory should care about most (empty = everything the narrator needs to keep the story consistent)" aria-label="Mission" />
        </div>
        <div className="flex flex-col gap-2">
          <span className="label-caps">Disposition (when you ask it)</span>
          <SliderField label="Skepticism" help="Low: takes things at face value. High: doubts what only one passage supports." value={d.skepticism} min={1} max={5} step={1} defaultValue={3} onChange={(n) => setD('skepticism', n)} />
          <SliderField label="Literalism" help="Low: reads between the lines. High: only what’s said outright." value={d.literalism} min={1} max={5} step={1} defaultValue={3} onChange={(n) => setD('literalism', n)} />
          <SliderField label="Empathy" help="Low: sticks to what happened. High: puts how people feel first." value={d.empathy} min={1} max={5} step={1} defaultValue={3} onChange={(n) => setD('empathy', n)} />
        </div>
        <div className="flex flex-col gap-1.5">
          <span className="label-caps">Meaning search (every story)</span>
          <Select
            value={value}
            onChange={setEmbed}
            options={[{ value: 'auto', label: auto ? `Automatic — ${auto}` : 'Automatic — no embedding model found' }, ...models.map((m) => ({ value: `${m.connectorId}::${m.model}`, label: `${m.name}${m.local ? '' : ' (cloud)'}` })), { value: 'off', label: 'Off — keywords, connections and story time only' }]}
          />
          <p className="text-[11px] leading-snug text-fg-3">
            Recall runs four searches and keeps what they agree on: meaning (an embedding model — LM Studio ships nomic-embed-text), keywords, the people / places / things involved, and story time. {bank.embed ? `This story’s memory is embedded with ${bank.embed.model}.` : ''}
          </p>
        </div>
        <p className="text-[10.5px] leading-snug text-fg-3">Story memory follows Hindsight’s design (vectorize-io/hindsight, MIT).</p>
      </div>
    </Dialog>
  )
}

// ─── The foot and the panel ──────────────────────────────────────────────────

function MemoryFoot({ adv, bank, onEnable }: { adv: Adventure; bank: MemoryBank | undefined; onEnable: () => void }): React.JSX.Element {
  const work = useMemoryWork((s) => s.work[adv.id])
  const error = useMemoryWork((s) => s.error[adv.id])
  const [ask, setAsk] = useState(false)
  const [settings, setSettings] = useState(false)
  if (!adv.settings.memoryBank) {
    return (
      <div className="flex items-center gap-3 rounded-2xl border border-line bg-white/[0.03] p-3">
        <Brain className="size-4 shrink-0 text-fg-3" />
        <span className="flex-1 text-[12px] leading-snug text-fg-2">Memory is off for this story: nothing new is remembered, and the AI doesn’t read it.</span>
        <Button size="sm" variant="primary" onClick={onEnable}>
          Turn on
        </Button>
      </div>
    )
  }
  const waiting = bank ? adv.actions.filter((a, i) => a.type !== 'see' && a.text.trim() && i < adv.actions.length - 3 && !bank.retained[a.id]).length : 0
  const stageWords = work ? (work.stage === 'reading' ? `Reading passages ${(work.from ?? 0) + 1}–${(work.upTo ?? 0) + 1} into facts` : work.stage === 'observing' ? 'Forming observations' : work.stage === 'models' ? 'Updating the standing answers' : 'Indexing for the meaning search') : ''
  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-h-9 items-center gap-2.5 rounded-2xl border border-line bg-white/[0.03] px-3 py-2">
        {work ? (
          <>
            <Loader size={16} />
            <span className="flex-1 text-[12px] leading-snug text-fg-2">
              {stageWords}
              {work.kind === 'all' && work.left > 0 ? ` · ${work.left} to go` : ''}
            </span>
            {work.kind === 'all' && (
              <Button size="xs" variant="ghost" onClick={() => stopRemembering(adv.id)}>
                Stop
              </Button>
            )}
          </>
        ) : waiting > 0 ? (
          <>
            <Brain className="size-4 shrink-0 text-fg-3" />
            <span className="flex-1 text-[12px] leading-snug text-fg-2">
              {waiting} passage{waiting === 1 ? '' : 's'} not read into memory yet
            </span>
            <Button size="xs" variant="glass" onClick={() => void rememberAll(adv.id)}>
              Remember now
            </Button>
          </>
        ) : (
          <>
            <Brain className="size-4 shrink-0 text-fg-3" />
            <span className="flex-1 text-[12px] leading-snug text-fg-3">{bank?.facts.length ? 'Up to date. The newest passages are read after a few more.' : 'The memory starts after a few passages.'}</span>
          </>
        )}
        <Menu
          align="end"
          trigger={
            <span>
              <IconButton label="Memory options" size="sm" className="max-md:size-9">
                <Ellipsis className="size-4" />
              </IconButton>
            </span>
          }
        >
          <MenuItem icon={<Settings2 />} disabled={!bank} onSelect={() => setSettings(true)}>
            Mission, disposition, meaning search…
          </MenuItem>
          <MenuItem icon={<RefreshCw />} disabled={!!work || adv.actions.length < 2} onSelect={() => setAsk(true)}>
            Remember the whole story again…
          </MenuItem>
        </Menu>
      </div>
      {error && <p className="px-1 text-[11.5px] leading-snug text-danger">{error}</p>}
      {bank && <BankSettings adv={adv} bank={bank} open={settings} onOpenChange={setSettings} />}
      <Dialog
        open={ask}
        onOpenChange={setAsk}
        title="Remember the whole story again?"
        width={440}
        footer={
          <>
            <Button variant="ghost" onClick={() => setAsk(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setAsk(false)
                void rebuildMemory(adv.id)
              }}
            >
              Remember again
            </Button>
          </>
        }
      >
        <p className="px-5 py-4 text-[12.5px] leading-relaxed text-fg-2">The story model reads every passage again: facts, observations and the standing answers are written from scratch. What you wrote or edited yourself stays. On a long story this takes a while; it stops when you play a turn.</p>
      </Dialog>
    </div>
  )
}

function MemoryBody({ adv, bank, wide }: { adv: Adventure; bank: MemoryBank; wide: boolean }): React.JSX.Element {
  const [tab, setTab] = useState<Tab>('overview')
  const [focus, setFocus] = useState<string>()
  const stats = bankStats(bank)
  const toEntity = (id: string): void => {
    setFocus(id)
    setTab('entities')
  }
  return (
    <div className="flex flex-col gap-3">
      <Segmented
        size="sm"
        className="w-full [&>button]:flex-auto [&>button]:justify-center [&>button]:px-1 [&>button]:whitespace-nowrap"
        value={tab}
        onChange={(t) => {
          setTab(t)
          if (t !== 'entities') setFocus(undefined)
        }}
        items={[
          { value: 'overview', label: 'Now' },
          { value: 'observations', label: wide ? 'Observations' : 'Beliefs', count: stats.observations || undefined },
          { value: 'facts', label: 'Facts', count: stats.facts || undefined },
          { value: 'entities', label: wide ? 'People & places' : 'Who', count: stats.entities || undefined },
          { value: 'ask', label: 'Ask', icon: <Search /> }
        ]}
      />
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={tab} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.2, ease }}>
          {tab === 'overview' && <Overview adv={adv} bank={bank} wide={wide} />}
          {tab === 'observations' && <Observations adv={adv} bank={bank} onEntity={toEntity} />}
          {tab === 'facts' && <Facts adv={adv} bank={bank} onEntity={toEntity} />}
          {tab === 'entities' && <Entities adv={adv} bank={bank} focus={focus} setFocus={setFocus} />}
          {tab === 'ask' && <Ask adv={adv} bank={bank} />}
        </motion.div>
      </AnimatePresence>
    </div>
  )
}

export function MemoryPanel({ adv, onEnable }: { adv: Adventure; onEnable: () => void }): React.JSX.Element {
  const bank = useDoc('storyMemory', adv.id)
  const [wide, setWide] = useState(false)
  // The bank is made the first time the story is opened here (from its old memory when it had one).
  useEffect(() => {
    if (!bank && adv.settings.memoryBank) void loadBank(adv).catch(() => {})
  }, [adv.id, !!bank, adv.settings.memoryBank])
  const stats = bank ? bankStats(bank) : undefined
  return (
    <div className="flex flex-col gap-3">
      {bank && stats && (
        <div className="flex items-center gap-2 px-1">
          <span className="flex-1 text-[11px] leading-snug text-fg-3">
            {stats.facts} facts ({stats.experience} the player’s own) · {stats.observations} observations · {stats.entities} people, places &amp; things
            {stats.pending > 0 ? ` · ${stats.pending} to consolidate` : ''}
          </span>
          <IconButton label="Open the memory wide" size="sm" onClick={() => setWide(true)}>
            <Maximize2 className="size-3.5" />
          </IconButton>
        </div>
      )}
      {bank ? <MemoryBody adv={adv} bank={bank} wide={false} /> : adv.settings.memoryBank && <Loader className="mx-auto my-6" />}
      <MemoryFoot adv={adv} bank={bank} onEnable={onEnable} />
      {adv.memories.length > 0 && <OlderFacts adv={adv} />}
      {bank && (
        <Dialog open={wide} onOpenChange={setWide} title={`Memory — ${adv.title}`} description={`${stats?.facts ?? 0} facts · ${stats?.observations ?? 0} observations · ${stats?.entities ?? 0} people, places & things`} width={980}>
          <div className="max-h-[72vh] overflow-y-auto px-5 py-4">
            <MemoryBody adv={adv} bank={bank} wide />
          </div>
        </Dialog>
      )}
    </div>
  )
}

/** The older memory bank's facts (stories from before): still read, no longer written. */
function OlderFacts({ adv }: { adv: Adventure }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <div className="rounded-2xl border border-line bg-white/[0.02] px-3">
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="flex w-full items-center gap-2 py-2.5 text-left">
        <span className="flex-1 text-[12px] font-semibold text-fg-2">Older facts</span>
        <Badge>{adv.memories.length}</Badge>
        <ChevronDown className={cn('size-4 text-fg-3 transition-transform duration-200', open && 'rotate-180')} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div key="facts" {...fold} className="overflow-hidden">
            <p className="pb-2 text-[11px] leading-snug text-fg-3">From the memory bank this story had before. The AI still reads the ones that come up.</p>
            <div className="flex flex-col gap-1.5 pb-3">
              {[...adv.memories].reverse().map((f) => (
                <div key={f.id} className="group/f flex items-start gap-2 rounded-lg bg-white/[0.03] px-2.5 py-2 text-[12px] leading-snug text-fg-2">
                  <span className="mt-1.5 size-1 shrink-0 rounded-full bg-accent" />
                  <span className="flex-1">{f.text}</span>
                  <button
                    onClick={() => void db.update('adventures', adv.id, (cur) => ({ ...cur, memories: cur.memories.filter((x) => x.id !== f.id) }))}
                    aria-label="Forget"
                    className="text-fg-3 opacity-0 transition group-hover/f:opacity-100 hover:text-danger max-md:-m-2 max-md:grid max-md:size-8 max-md:shrink-0 max-md:place-items-center max-md:opacity-100"
                  >
                    <Trash2 className="size-3 max-md:size-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
