// "Recommended on Chub" — Stories home: characters and scenarios that fit what the user plays, each one click
// from a new story (Play) or from joining a story (Add to a story). Characters page: characters to import.
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowRight, Compass, FileUp, Play, RefreshCw, UserPlus, UserRoundPlus } from 'lucide-react'
import type { ChubItem } from '@shared/chub'
import { Button, IconButton } from '@/components/ui/button'
import { SectionTitle } from '@/components/ui/misc'
import { ease, stagger } from '@/lib/motion'
import { NEEDS_PC, useOffline } from '@/lib/offline'
import { useCompact } from '@/lib/platform'
import { cn } from '@/lib/utils'
import { isReachable, itemKey } from './api'
import { AddToStoryDialog, newStoryFrom, saveAsCharacter, srcOf, type ChubSrc } from './actions'
import { ChubDetailsDialog } from './Details'
import { useCardFile } from './Files'
import { ChubCard, ChubCardSkeleton, type TagHandlers } from './ItemCard'
import { NsfwToggle, ReachNote, useChubStatus } from './parts'
import { useChubRecommended } from './search'

const ROW = '-mx-2 mt-4 flex gap-3.5 overflow-x-auto px-2 pt-1 pb-3 max-md:-mx-4 max-md:snap-x max-md:snap-mandatory max-md:scroll-px-4 max-md:gap-3 max-md:px-4'
const TILE = 'w-[212px] shrink-0 max-md:w-[168px] max-md:snap-start'

export function ChubRecommended({ className }: { className?: string }): React.JSX.Element {
  const navigate = useNavigate()
  const status = useChubStatus()
  const offline = useOffline((s) => s.offline)
  const enabled = !offline && !!status && isReachable(status)
  const rec = useChubRecommended({ for: 'stories', limit: 16 }, enabled)
  const [open, setOpen] = useState<ChubItem | null>(null)
  const [adding, setAdding] = useState<ChubSrc | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const file = useCardFile()
  const compact = useCompact()
  const browse = (params = ''): void => void navigate(`/stories/chub${params}`)
  const tags: TagHandlers = {
    onInclude: (t) => browse(`?tag=${encodeURIComponent(t)}`),
    onAuthor: (a) => browse(`?author=${encodeURIComponent(a)}`)
  }
  const play = async (item: ChubItem): Promise<void> => {
    setPlaying(itemKey(item))
    await newStoryFrom(srcOf(item), { both: item.kind === 'character', play: true }, navigate)
    setPlaying(null)
  }

  return (
    <motion.section initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease }} className={className}>
      <SectionTitle
        icon={<Compass />}
        action={
          <div className="flex items-center gap-2">
            {!offline && !compact && <NsfwToggle compact />}
            {!offline && (
              <IconButton label="Import a card file" variant="secondary" size="md" onClick={() => void file.pick()} className="max-md:size-9">
                <FileUp className="size-3.5" />
              </IconButton>
            )}
            <Button size="sm" variant="secondary" iconRight={<ArrowRight className="size-3.5" />} disabled={offline} onClick={() => browse()} className="max-md:h-9">
              Browse Chub
            </Button>
          </div>
        }
      >
        Recommended on Chub
      </SectionTitle>
      {offline ? (
        <p className="mt-3 text-[12.5px] text-fg-3">{NEEDS_PC}</p>
      ) : !enabled && status ? (
        <ReachNote status={status} onImportFile={() => void file.pick()} className="mt-4" />
      ) : (
        <>
          {compact && (
            <div className="mt-1 flex items-center gap-2">
              <NsfwToggle compact />
            </div>
          )}
          <AnimatePresence mode="wait" initial={false}>
            {!status || rec.initial ? (
              <motion.div key="loading" exit={{ opacity: 0 }} className={ROW}>
                {Array.from({ length: 6 }, (_, i) => (
                  <ChubCardSkeleton key={i} className={TILE} />
                ))}
              </motion.div>
            ) : rec.error && !rec.items.length ? (
              <motion.div key="error" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="mt-4 flex items-center gap-3 rounded-2xl border border-line bg-white/[0.02] p-4 text-[12.5px] text-fg-2">
                <span className="min-w-0 flex-1">Chub didn’t answer: {rec.error}</span>
                <Button size="sm" variant="ghost" icon={<RefreshCw className="size-3.5" />} onClick={rec.reload}>
                  Try again
                </Button>
              </motion.div>
            ) : !rec.items.length ? (
              <motion.div key="empty" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="mt-4 rounded-2xl border border-dashed border-line-strong p-5 text-[12.5px] text-fg-2">
                Nothing to recommend right now.{' '}
                <button className="font-semibold text-accent hover:brightness-125" onClick={() => browse()}>
                  Browse Chub
                </button>{' '}
                to find characters and worlds for your stories.
              </motion.div>
            ) : (
              <motion.div key="list" variants={stagger(0.04, 0.05)} initial="initial" animate="animate" className={ROW}>
                {rec.items.map((it) => (
                  <ChubCard
                    key={itemKey(it)}
                    item={it}
                    className={TILE}
                    imageClassName="aspect-[4/4.2] max-md:aspect-[4/4.4]"
                    onOpen={() => setOpen(it)}
                    tags={tags}
                    actions={
                      it.kind === 'character' || it.kind === 'lorebook' ? (
                        <>
                          <Button size="xs" variant="primary" icon={<Play className="size-2.5 fill-current" />} loading={playing === itemKey(it)} disabled={!!playing} onClick={() => void play(it)} className="h-7 flex-1 rounded-lg text-[11.5px]">
                            Play
                          </Button>
                          <Button size="xs" variant="secondary" icon={<UserPlus className="size-3" />} onClick={() => setAdding(srcOf(it))} className="h-7 flex-1 rounded-lg text-[11.5px]">
                            Add
                          </Button>
                        </>
                      ) : undefined
                    }
                  />
                ))}
                {rec.hasMore && (
                  <button onClick={() => browse()} className={cn(TILE, 'grid place-items-center rounded-[18px] border border-dashed border-line-strong text-[12.5px] font-semibold text-fg-2 transition hover:border-[color-mix(in_oklab,var(--accent)_50%,transparent)] hover:text-fg')}>
                    <span className="flex items-center gap-1.5">
                      More on Chub <ArrowRight className="size-3.5" />
                    </span>
                  </button>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </>
      )}
      <ChubDetailsDialog item={open} onClose={() => setOpen(null)} tags={tags} />
      <AddToStoryDialog open={!!adding} onClose={() => setAdding(null)} src={adding} />
      {file.element}
    </motion.section>
  )
}

/** Characters page → Chub tab header strip: characters recommended for the user's cast. */
export function ChubCharacterPicks({ className }: { className?: string }): React.JSX.Element | null {
  const navigate = useNavigate()
  const status = useChubStatus()
  const offline = useOffline((s) => s.offline)
  const enabled = !offline && !!status && isReachable(status)
  const rec = useChubRecommended({ for: 'characters', kind: 'character', limit: 12 }, enabled)
  const [open, setOpen] = useState<ChubItem | null>(null)
  const [saving, setSaving] = useState<string | null>(null)
  if (!enabled || (!rec.initial && !rec.items.length)) return null
  return (
    <section className={className}>
      <div className="label-caps">Picked for you</div>
      <motion.div variants={stagger(0.04, 0.05)} initial="initial" animate="animate" className={ROW.replace('mt-4', 'mt-2')}>
        {rec.initial
          ? Array.from({ length: 6 }, (_, i) => <ChubCardSkeleton key={i} size="sm" className={TILE} />)
          : rec.items.map((it) => (
              <ChubCard
                key={itemKey(it)}
                item={it}
                size="sm"
                className={TILE}
                onOpen={() => setOpen(it)}
                actions={
                  <Button
                    size="xs"
                    variant="secondary"
                    icon={<UserRoundPlus className="size-3" />}
                    loading={saving === itemKey(it)}
                    onClick={async () => {
                      setSaving(itemKey(it))
                      await saveAsCharacter(srcOf(it), navigate)
                      setSaving(null)
                    }}
                    className="h-7 flex-1 rounded-lg text-[11.5px]"
                  >
                    Save
                  </Button>
                }
              />
            ))}
      </motion.div>
      <ChubDetailsDialog item={open} onClose={() => setOpen(null)} />
    </section>
  )
}
