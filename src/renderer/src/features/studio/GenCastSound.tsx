// Gen Space → Characters & audio (MiniMax H3 video): who is in the clip (their sheet pictures keep them on-model —
// FastH3 Omni takes them directly, FastH3 starts on a keyframe the image editor paints from them) and the audio the
// clip follows: a song or recording from the library, the part of it the clip covers (2–15 s; the clip is exactly
// that long) and whether the characters sing it, say it or it just plays under the shot. Sung clips follow the
// song's vocals alone (split once with the stem splitter) and get the whole song back as their sound. Generating is
// in GenSpace.
import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, Mic, Plus, UsersRound, X } from 'lucide-react'
import type { ID } from '@shared/types'
import { characterRefs, isRefRecipe } from '@/lib/characters'
import { clock, defaultSpan, fitSpan, guessMode, spanSeconds, stemSplitter, vocalsStemOf, SPAN_MAX, SPAN_MIN, type AudioSpan, type LipSyncMode, type StemSplitter } from '@/lib/lip-sync'
import { cn } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { isTouch, useCompact } from '@/lib/platform'
import { hasVoice } from '@/lib/voice-refs'
import { db, useCollection, useDoc } from '@/stores/db'
import { MediaSlot } from '@/components/media'
import { Button } from '@/components/ui/button'
import { Segmented, Switch } from '@/components/ui/controls'
import { Menu, MenuItem, Select } from '@/components/ui/overlay'
import { SectionPicker } from '../music/components/SectionPicker'
import { Face } from './ExtendDialog'

export interface CastSound {
  characterIds: ID[]
  span?: AudioSpan
  mode: LipSyncMode
  /** Who sings / speaks the audio: a character id, or 'all'. */
  singer: ID | 'all'
  /**
   * Sung: the lips follow the song's vocals alone (split out first). Unset = yes when they're split already or the
   * stem splitter is installed; `true` set by the user also installs the splitter when it's missing.
   */
  vocals?: boolean
}

export const NO_CAST: CastSound = { characterIds: [], mode: 'sung', singer: 'all' }

/** Is there anything to do with it (characters picked or audio chosen)? */
export const castActive = (c: CastSound): boolean => c.characterIds.length > 0 || !!c.span

/** The names whose lips follow the audio. */
export function singersOf(c: CastSound): string[] {
  const people = c.characterIds.map((id) => db.get('characters', id)).filter((x) => !!x)
  if (c.mode === 'music') return []
  if (c.singer !== 'all') {
    const one = people.find((p) => p.id === c.singer)
    if (one) return [one.name]
  }
  return c.singer === 'all' && people.length > 1 ? people.map((p) => p.name) : people.slice(0, 1).map((p) => p.name)
}

export function GenCastSound({ value, onChange, recipeId, hasFirstFrame, audio: withAudio = true }: { value: CastSound; onChange: (v: CastSound) => void; recipeId: string; hasFirstFrame: boolean; audio?: boolean }): React.JSX.Element {
  const characters = useCollection('characters')
  const audio = useDoc('assets', value.span?.assetId)
  const compact = useCompact() || isTouch
  const set = (patch: Partial<CastSound>): void => onChange({ ...value, ...patch })
  const people = value.characterIds.map((id) => characters.find((c) => c.id === id)).filter((c) => !!c)
  const pictured = people.filter((c) => characterRefs(c, 1).length)
  const others = characters.filter((c) => !value.characterIds.includes(c.id) && !c.fromStory).sort((a, b) => b.updatedAt - a.updatedAt)
  const seconds = value.span ? spanSeconds(value.span) : undefined

  const pickAudio = (id: ID | undefined): void => {
    if (!id) return set({ span: undefined })
    const a = db.get('assets', id)
    const span = defaultSpan(a)
    set({ span, mode: guessMode(a) })
  }

  const how =
    isRefRecipe(recipeId)
      ? pictured.length
        ? 'Their sheet pictures are referenced directly, so they stay on-model.'
        : people.length
          ? 'Give them a portrait or sheet so the reference model can keep them on-model.'
          : ''
      : pictured.length && !hasFirstFrame
        ? 'A first frame is painted from their sheet (the image editor), then FastH3 animates it.'
        : ''

  return (
    <div className="mt-2.5 flex flex-col gap-3 rounded-xl border border-line bg-white/[0.02] p-2.5">
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-1.5">
          <UsersRound className="size-3.5 text-fg-3" />
          <span className="label-caps flex-1">Characters</span>
          <Menu
            align="end"
            className="max-h-[320px] overflow-y-auto"
            trigger={
              <Button size="xs" variant="ghost" icon={<Plus className="size-3" />} className="max-md:h-8" disabled={!others.length}>
                Add
              </Button>
            }
          >
            {others.map((c) => (
              <MenuItem key={c.id} icon={<Face c={c} className="size-4" />} hint={hasVoice(c.voice) ? <Mic className="size-3" /> : undefined} onSelect={() => set({ characterIds: [...value.characterIds, c.id] })}>
                {c.name}
              </MenuItem>
            ))}
          </Menu>
        </div>
        {people.length ? (
          <div className="flex flex-wrap gap-1.5">
            <AnimatePresence initial={false}>
              {people.map((c) => (
                <motion.span
                  key={c.id}
                  layout
                  initial={{ opacity: 0, scale: 0.85 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.85 }}
                  transition={spring}
                  className="flex h-7.5 items-center gap-1.5 rounded-full border border-[color-mix(in_oklab,var(--accent)_40%,transparent)] bg-[color-mix(in_oklab,var(--accent)_10%,transparent)] pr-0.5 pl-0.5 text-[11.5px] font-medium max-md:h-9"
                >
                  <Face c={c} className="size-6" />
                  <span className="max-w-[110px] truncate">{c.name}</span>
                  <button
                    type="button"
                    onClick={() => set({ characterIds: value.characterIds.filter((x) => x !== c.id), singer: value.singer === c.id ? 'all' : value.singer })}
                    className="grid size-6 place-items-center rounded-full text-fg-3 transition hover:bg-white/10 hover:text-fg"
                    aria-label={`Remove ${c.name}`}
                  >
                    <X className="size-3" />
                  </button>
                </motion.span>
              ))}
            </AnimatePresence>
          </div>
        ) : (
          <div className="text-[11px] text-fg-3">{characters.length ? 'Who’s in the clip — their sheet keeps them looking the same.' : 'No characters yet — make some on the Characters page.'}</div>
        )}
        {how && <div className="text-[10.5px] leading-snug text-fg-3">{how}</div>}
      </div>

      {withAudio && (
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center gap-1.5">
          <AudioLines className="size-3.5 text-fg-3" />
          <span className="label-caps flex-1">Audio</span>
          {audio && (
            <button type="button" onClick={() => set({ span: undefined })} className="flex items-center gap-1 text-[10.5px] text-fg-3 hover:text-fg" aria-label="Remove the audio">
              <X className="size-3" /> Remove
            </button>
          )}
        </div>
        {!audio || !value.span ? (
          <>
            <MediaSlot kind="audio" value={undefined} onChange={pickAudio} label={compact ? 'Add a song or recording' : 'Drop or pick a song or recording'} />
            <div className="text-[10.5px] leading-snug text-fg-3">The clip follows it from the first frame — pick the part it covers, and whether they sing or say it.</div>
          </>
        ) : (
          <>
            <div className="truncate text-[11.5px] text-fg-2" title={audio.name}>
              {audio.name}
            </div>
            <SectionPicker
              assetId={audio.id}
              duration={audio.duration ?? value.span.end}
              value={{ start: value.span.start, end: value.span.end }}
              onChange={(v) => set({ span: fitSpan({ assetId: audio.id, start: v.start, end: v.end }) })}
              minLength={SPAN_MIN}
              maxLength={SPAN_MAX}
              height={52}
            />
            <div className="text-[10.5px] text-fg-3">
              Covers {clock(value.span.start)} – {clock(value.span.end)} · the clip is {seconds} s
              {value.span.end - value.span.start > SPAN_MAX + 0.01 ? ` (H3’s longest is ${SPAN_MAX} s)` : ''}
            </div>
            <Segmented<LipSyncMode>
              size="sm"
              className="w-full [&>button]:flex-1 [&>button]:justify-center"
              value={value.mode}
              onChange={(mode) => set({ mode })}
              items={[
                { value: 'sung', label: 'They sing it' },
                { value: 'spoken', label: 'They say it' },
                { value: 'music', label: 'Just music' }
              ]}
            />
            {value.mode !== 'music' && people.length > 1 && (
              <div className="flex items-center gap-2">
                <span className={cn('shrink-0 text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase')}>Lips</span>
                <Select
                  size="sm"
                  className="min-w-0 flex-1"
                  value={value.singer}
                  onChange={(v) => set({ singer: v })}
                  options={[{ value: 'all', label: 'Everyone' }, ...people.map((c) => ({ value: c.id, label: c.name }))]}
                />
              </div>
            )}
            {value.mode === 'sung' && <VocalsRow assetId={audio.id} value={value.vocals} onChange={(vocals) => set({ vocals })} />}
            {value.mode !== 'music' && !people.length && <div className="text-[10.5px] leading-snug text-fg-3">Add the character who {value.mode === 'sung' ? 'sings' : 'speaks'} so their lips follow it.</div>}
          </>
        )}
      </div>
      )}
    </div>
  )
}

/** Sung: lips on the song's vocals alone (split out first), with the whole song put back as the clip's sound. */
function VocalsRow({ assetId, value, onChange }: { assetId: ID; value?: boolean; onChange: (v: boolean) => void }): React.JSX.Element {
  const [tool, setTool] = useState<StemSplitter | undefined>()
  useEffect(() => {
    let live = true
    void stemSplitter().then((t) => live && setTool(t))
    return () => {
      live = false
    }
  }, [])
  useCollection('assets')
  const split = !!vocalsStemOf(assetId)
  const on = value ?? (split || !!tool?.ready)
  const note = split
    ? 'The vocals are already split from this song.'
    : tool?.ready
      ? 'The song’s vocals are split out first (a minute or two).'
      : tool
        ? `Installs the stem splitter first (${tool.download ?? 'a one-time download'}). Off: the lips follow the whole mix.`
        : ''
  return (
    <div className="flex items-start gap-2.5 rounded-lg bg-white/[0.03] px-2.5 py-2">
      <div className="min-w-0 flex-1">
        <div className="text-[11.5px] font-medium text-fg-2">Lips on the vocals alone</div>
        <div className="text-[10.5px] leading-snug text-fg-3">{on ? `${note} The clip gets the whole song back as its sound.` : note || 'The lips follow the whole mix.'}</div>
      </div>
      <Switch size="sm" checked={on} onChange={onChange} />
    </div>
  )
}
