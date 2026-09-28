// Scripts panel → Inner Self: who has a mind, and what they think. Inner Self
// keeps both in story cards (the config card's character list, one brain card
// each); this edits the list and shows the brains without opening the cards.
import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Brain, ChevronDown, Plus, Trash2, User, X } from 'lucide-react'
import type { Adventure } from '@shared/types'
import { Button, IconButton } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/misc'
import { Menu, MenuItem, MenuLabel, MenuSeparator } from '@/components/ui/overlay'
import { ease, spring } from '@/lib/motion'
import { cn } from '@/lib/utils'
import { configPlayer, firstName, isInnerSelfConfig, minds, seededConfigCard, storyCharacterNames, withAgents, type Mind } from '../../engine/scripts/innerself'

type Change = (p: Partial<Adventure> | ((cur: Adventure) => Partial<Adventure>)) => void

/** Rewrite the character list (creating the config card Inner Self will adopt if it hasn't run yet); `forget` also deletes a brain card. */
function setNames(change: Change, names: string[], forget?: string): void {
  change((cur) => {
    let cards = forget ? cur.cards.filter((c) => c.id !== forget) : cur.cards
    const config = cards.find(isInnerSelfConfig)
    cards = config ? cards.map((c) => (c.id === config.id ? { ...withAgents(c, names), updatedAt: Date.now() } : c)) : [...cards, seededConfigCard(cur, names)]
    return { cards }
  })
}

function MindRow({ mind, onRemove }: { mind: Mind; onRemove: (forget: boolean) => void }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const n = mind.thoughts.length
  const sorted = [...mind.thoughts].sort((a, b) => (b.label ?? 0) - (a.label ?? 0))
  return (
    <motion.div layout="position" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, scale: 0.97 }} transition={{ duration: 0.2, ease }} className="rounded-xl border border-line bg-white/[0.025]">
      <div className="flex items-center gap-2 py-1.5 pr-1.5 pl-3">
        <button onClick={() => n && setOpen((v) => !v)} className={cn('flex min-w-0 flex-1 items-center gap-2 text-left', !n && 'cursor-default')} aria-expanded={open}>
          <span className="truncate text-[13px] font-semibold">{mind.name}</span>
          <Badge tone={n ? 'accent' : 'default'}>{n ? `${n} thought${n === 1 ? '' : 's'}` : 'no thoughts yet'}</Badge>
          {n > 0 && (
            <motion.span animate={{ rotate: open ? 180 : 0 }} transition={spring} className="text-fg-3">
              <ChevronDown className="size-3.5" />
            </motion.span>
          )}
        </button>
        {mind.brain && n > 0 ? (
          <Menu
            align="end"
            trigger={
              <IconButton label={`Remove ${mind.name}`} size="sm" variant="ghost">
                <X className="size-3.5" />
              </IconButton>
            }
          >
            <MenuLabel>{mind.name}</MenuLabel>
            <MenuItem danger icon={<Trash2 />} onSelect={() => onRemove(true)} description="Deletes the brain card and everything in it.">
              Remove and forget {n} thought{n === 1 ? '' : 's'}
            </MenuItem>
          </Menu>
        ) : (
          <IconButton label={`Remove ${mind.name}`} size="sm" variant="ghost" onClick={() => onRemove(!!mind.brain)}>
            <X className="size-3.5" />
          </IconButton>
        )}
      </div>
      <AnimatePresence initial={false}>
        {open && n > 0 && (
          <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.2, ease }}>
            <ul className="selectable flex flex-col gap-1.5 border-t border-line px-3 py-2.5">
              {sorted.map((t) => (
                <li key={t.key} className="text-[12px] leading-snug">
                  <span className="font-mono text-[11px] text-accent-2">{t.key}</span>
                  <span className="text-fg-3"> · </span>
                  <span className="text-fg-2">{t.text}</span>
                </li>
              ))}
            </ul>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}

export function InnerSelfMinds({ adv, change }: { adv: Adventure; change: Change }): React.JSX.Element {
  const config = adv.cards.find(isInnerSelfConfig)
  const list = useMemo(() => minds(adv.cards), [adv.cards])
  // Before Inner Self first runs, Stitch will list the story's characters for it.
  const pending = !config && !list.length ? storyCharacterNames(adv) : []
  const names = list.map((m) => m.name)
  const suggestions = storyCharacterNames(adv, 40).filter((n) => !names.some((x) => x.toLowerCase() === n.toLowerCase()))
  const [custom, setCustom] = useState('')
  const [adding, setAdding] = useState(false)
  const player = (config && configPlayer(config)) || firstName(adv.player.name ?? '')

  const add = (name: string): void => {
    const n = name.trim()
    if (!n || names.some((x) => x.toLowerCase() === n.toLowerCase())) return
    setNames(change, [...(config ? names : pending), n])
  }
  const remove = (m: Mind, forget: boolean): void => setNames(change, names.filter((x) => x !== m.name), forget ? m.brain?.id : undefined)

  return (
    <div className="flex flex-col gap-2.5 rounded-2xl border border-line bg-white/[0.02] p-3.5">
      <div className="flex items-start gap-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-grad-soft text-accent">
          <Brain className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold">Inner Self · Minds</div>
          <p className="text-[11.5px] leading-snug text-fg-3">
            These characters remember, plan and change as you play. When one is mentioned, the AI sometimes writes one of their thoughts into their brain card.
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <AnimatePresence initial={false}>
          {list.map((m) => (
            <MindRow key={m.name} mind={m} onRemove={(forget) => remove(m, forget)} />
          ))}
        </AnimatePresence>
        {!list.length && pending.length > 0 && (
          <p className="rounded-xl border border-dashed border-line px-3 py-2.5 text-[12px] text-fg-2">
            On your next turn, <b className="font-semibold text-fg">{pending.join(', ')}</b> get a mind — the characters in your story cards.
          </p>
        )}
        {!list.length && !pending.length && (
          <p className="rounded-xl border border-dashed border-warning/40 px-3 py-2.5 text-[12px] text-warning">Nobody has a mind yet, so Inner Self does nothing. Add a character below.</p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Menu
          trigger={
            <Button size="sm" variant="secondary" icon={<Plus className="size-3.5" />}>
              Add a character
            </Button>
          }
        >
          {suggestions.length > 0 && <MenuLabel>From your story cards</MenuLabel>}
          {suggestions.map((n) => (
            <MenuItem key={n} onSelect={() => add(n)}>
              {n}
            </MenuItem>
          ))}
          {suggestions.length > 0 && <MenuSeparator />}
          <MenuItem icon={<Plus />} onSelect={() => setTimeout(() => setAdding(true), 0)}>
            Someone else…
          </MenuItem>
        </Menu>
        {player && (
          <span className="flex items-center gap-1 text-[11.5px] text-fg-3">
            <User className="size-3" /> You play as <b className="font-semibold text-fg-2">{player}</b>
          </span>
        )}
      </div>
      <AnimatePresence initial={false}>
        {adding && (
          <motion.form
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.18, ease }}
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              add(firstName(custom))
              setCustom('')
              setAdding(false)
            }}
          >
            <Input autoFocus value={custom} onChange={(e) => setCustom(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setAdding(false)} placeholder="Their first name" className="flex-1" />
            <Button type="submit" size="sm" variant="primary" disabled={!custom.trim()}>
              Add
            </Button>
          </motion.form>
        )}
      </AnimatePresence>
    </div>
  )
}
