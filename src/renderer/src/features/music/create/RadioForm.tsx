// Create → Radio: start an AI radio station from a description (or grow it from one of your songs). Stitch writes and
// renders each next song while the one before plays (`engine/radio.ts`); this tab shows what's on air and how the
// next song is coming along.
import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Dices, Radio, RotateCcw, Square, X } from 'lucide-react'
import { create } from 'zustand'
import type { ID } from '@shared/types'
import { errorText } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { MeshArt } from '@/components/art'
import { Chip } from '@/components/ui/button'
import { Textarea } from '@/components/ui/input'
import { Loader } from '@/components/ui/loader'
import { ProgressBar } from '@/components/ui/misc'
import { Select, Tooltip } from '@/components/ui/overlay'
import { SongArt } from '../library/Cover'
import { playable } from '../library/song-utils'
import { useCurrentSongId } from '../player/store'
import { retryAiRadio, startAiRadio, stopAiRadio, useRadioStatus } from '../engine/radio'
import { useCreateDraft } from './draft'

const STATION_IDEAS = [
  'Late-night lo-fi with rain and soft piano',
  '90s anime openings: big hooks, bright guitars',
  'Synthwave for a night drive',
  'Cozy acoustic folk for a slow Sunday',
  'Dark trap with eerie bells',
  'Sunny bossa nova café',
  'Epic orchestral battle themes',
  'Bedroom pop about first love'
]

interface RadioTab {
  /** Create shows the Radio tab instead of Simple / Advanced / Sounds. */
  on: boolean
  prompt: string
  seedId?: ID
  instrumental: boolean
  busy: boolean
  set(p: Partial<Omit<RadioTab, 'set'>>): void
}

const KEY = 'stitch.music.radioTab'

function read(): Partial<RadioTab> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<RadioTab>
    return { on: !!v.on, prompt: typeof v.prompt === 'string' ? v.prompt : '', instrumental: !!v.instrumental }
  } catch {
    return {}
  }
}

export const useRadioTab = create<RadioTab>((set) => ({
  on: false,
  prompt: '',
  instrumental: false,
  busy: false,
  ...read(),
  set: (p) =>
    set((s) => {
      const next = { ...s, ...p }
      try {
        localStorage.setItem(KEY, JSON.stringify({ on: next.on, prompt: next.prompt, instrumental: next.instrumental }))
      } catch {
        /* storage blocked */
      }
      return p
    })
}))

export async function runRadio(): Promise<void> {
  const t = useRadioTab.getState()
  if (t.busy) return
  if (!t.prompt.trim() && !t.seedId) {
    toast.info('Describe the station, or pick a song to grow it from')
    return
  }
  t.set({ busy: true })
  try {
    await startAiRadio({ prompt: t.prompt, seedId: t.seedId, instrumental: t.instrumental || undefined, model: useCreateDraft.getState().draft.model })
  } catch (err) {
    toast.error('Couldn’t start the radio', errorText(err))
  } finally {
    useRadioTab.getState().set({ busy: false })
  }
}

export function RadioForm(): React.JSX.Element {
  const { prompt, seedId, instrumental, set } = useRadioTab()
  const [idea, setIdea] = useState(() => STATION_IDEAS[Math.floor(Math.random() * STATION_IDEAS.length)])
  const songs = useCollection('songs')
  const options = useMemo(
    () =>
      songs
        .filter((s) => playable(s) && (s.kind === 'song' || s.kind === 'upload' || s.kind === 'studio'))
        .sort((a, b) => (b.playedAt ?? b.createdAt) - (a.playedAt ?? a.createdAt))
        .slice(0, 60)
        .map((s) => ({ value: s.id, label: s.title || 'Untitled', hint: s.style.split(',').slice(0, 3).join(',') || undefined })),
    [songs]
  )
  const another = (): string => {
    const n = STATION_IDEAS.filter((x) => x !== idea)[Math.floor(Math.random() * (STATION_IDEAS.length - 1))]
    setIdea(n)
    return n
  }
  return (
    <>
      <OnAir />
      <div className="milled-field rounded-2xl p-3">
        <Textarea
          bare
          value={prompt}
          onChange={(e) => set({ prompt: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Tab' && !prompt) {
              e.preventDefault()
              set({ prompt: idea })
            }
          }}
          minRows={4}
          maxRows={10}
          maxLength={400}
          placeholder={idea}
          aria-label="What the station plays"
          className="text-[14px] leading-relaxed"
        />
        <div className="mt-2 flex items-center gap-2">
          <button
            onClick={() => set({ instrumental: !instrumental })}
            data-on={instrumental ? 'true' : undefined}
            aria-pressed={instrumental}
            className={cn('clay-btn h-8 rounded-full px-3 text-[12px] font-semibold max-md:h-9', instrumental ? 'glow-accent' : 'text-fg-3 hover:text-fg-2')}
          >
            Instrumental
          </button>
          <div className="flex-1" />
          <span className="text-[10.5px] text-fg-3 tabular-nums">{prompt ? `${prompt.length}/400` : 'Tab for this idea'}</span>
          <Tooltip content="Another idea">
            <motion.button whileTap={{ scale: 0.88, rotate: 90 }} transition={spring} onClick={() => (prompt ? set({ prompt: another() }) : another())} aria-label="Another idea" className="clay-ghost grid size-8 place-items-center rounded-full text-fg-3 hover:text-fg">
              <Dices className="size-4" />
            </motion.button>
          </Tooltip>
        </div>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {STATION_IDEAS.slice(0, 6).map((s) => (
          <Chip key={s} active={prompt === s} onClick={() => set({ prompt: s })}>
            {s.split(':')[0]}
          </Chip>
        ))}
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="label-caps">Grow it from a song (optional)</span>
        <div className="flex items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <Select size="sm" value={seedId} onChange={(v) => set({ seedId: v })} placeholder={options.length ? 'Pick one of your songs' : 'No finished songs yet'} options={options} />
          </div>
          {seedId && (
            <Tooltip content="Don’t grow it from a song">
              <button onClick={() => set({ seedId: undefined })} aria-label="Clear the song" className="clay-ghost grid size-8 shrink-0 place-items-center rounded-full text-fg-3 hover:text-fg">
                <X className="size-3.5" />
              </button>
            </Tooltip>
          )}
        </div>
        <p className="text-[11.5px] leading-snug text-fg-3">
          {seedId ? 'It plays first, and every new song keeps its sound.' : 'Each song is written and rendered while the one before it plays.'} New songs go to Library → Workspaces → Radio.
        </p>
      </div>
    </>
  )
}

/** What's on air: the station, the song playing and the next one being made. */
function OnAir(): React.JSX.Element {
  const { station, label, progress, next } = useRadioStatus()
  const songs = useCollection('songs')
  const currentId = useCurrentSongId()
  const current = songs.find((s) => s.id === currentId)
  return (
    <AnimatePresence initial={false}>
      {station && (
        <motion.div key={station.id} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.3, ease }} className="overflow-hidden">
          <div className="glass hairline flex flex-col gap-2.5 rounded-2xl p-3">
            <div className="flex items-center gap-3">
              {current && station.made.concat(station.seedId ?? []).includes(current.id) ? (
                <SongArt song={current} className="size-12 shrink-0 rounded-xl ring-1 ring-white/10" />
              ) : (
                <MeshArt seed={station.id} icon={<Radio />} live className="size-12 shrink-0 rounded-xl" />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-accent uppercase">
                  <span className="relative grid size-2 place-items-center">
                    <span className="absolute size-2 animate-ping rounded-full bg-accent/60" />
                    <span className="size-1.5 rounded-full bg-accent" />
                  </span>
                  On air
                </div>
                <div className="truncate text-[13px] font-semibold">{station.title}</div>
                <div className="truncate text-[11.5px] text-fg-3">
                  {current && station.made.concat(station.seedId ?? []).includes(current.id) ? `Playing ${current.title}` : station.made.length ? `${station.made.length} new song${station.made.length === 1 ? '' : 's'} so far` : 'Tuning in…'}
                </div>
              </div>
              {station.failures >= 3 ? (
                <Tooltip content="Try making the next song again">
                  <button onClick={retryAiRadio} aria-label="Try again" className="clay-btn grid size-9 shrink-0 place-items-center rounded-full text-fg-2 hover:text-fg">
                    <RotateCcw className="size-4" />
                  </button>
                </Tooltip>
              ) : null}
              <Tooltip content="Stop the radio">
                <button onClick={stopAiRadio} aria-label="Stop the radio" className="clay-btn grid size-9 shrink-0 place-items-center rounded-full text-fg-2 hover:text-fg">
                  <Square className="size-3.5" />
                </button>
              </Tooltip>
            </div>
            {label && (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2 text-[11.5px] text-fg-2">
                  {next && <Loader size={12} />}
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  {next?.title && next.title !== 'Untitled' && next.status !== 'writing' && <span className="max-w-[45%] shrink-0 truncate text-fg-3">{next.title}</span>}
                </div>
                {next && <ProgressBar value={next.status === 'rendering' ? progress : undefined} />}
              </div>
            )}
            {station.error && station.failures < 3 && <p className="text-[11px] leading-snug text-warning">Last try failed ({station.error}) — trying again.</p>}
            {station.error && station.failures >= 3 && <p className="text-[11px] leading-snug text-danger">{station.error}</p>}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

export function RadioFooter(): React.JSX.Element {
  const busy = useRadioTab((s) => s.busy)
  const ready = useRadioTab((s) => !!s.prompt.trim() || !!s.seedId)
  const { station } = useRadioStatus()
  return (
    <div className="border-t border-line px-3 pt-2.5 pb-3 max-md:pb-[calc(var(--sab,0px)+12px)]">
      <Tooltip content={ready ? (station ? 'Starts this station instead of the one on air' : 'The first song plays while the next is made') : 'Describe the station, or pick a song'}>
        <motion.button
          whileTap={ready && !busy ? { scale: 0.975 } : undefined}
          transition={spring}
          disabled={!ready || busy}
          onClick={() => void runRadio()}
          className={cn('relative flex h-12 w-full items-center justify-center gap-2 overflow-hidden rounded-full text-[14px] font-semibold', ready ? 'clay-accent bg-grad text-white' : 'clay text-fg-3')}
        >
          {busy && <span className="shimmer absolute inset-0" />}
          <Radio className="relative size-4" />
          <span className="relative">{busy ? 'Tuning in…' : station ? 'Start this station' : 'Start radio'}</span>
        </motion.button>
      </Tooltip>
    </div>
  )
}
