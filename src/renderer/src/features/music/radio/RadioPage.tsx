// Music studio → Radio (/studio/music/radio): free radio from the internet — genre stations (Audius: Lo-fi, EDM,
// House…), For you (learns from what you like), live stations (Radio Browser) — plus a way into the AI radio that
// makes its own songs. What's on shows on top: like it, skip it, put it in a playlist, download it for offline
// (when the artist allows), save a live station.
import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'motion/react'
import { Download, ExternalLink, FolderOpen, Heart, ListPlus, Pause, Play, Radio, Sparkles, Square, Star, ThumbsDown, ThumbsUp, Wand2 } from 'lucide-react'
import type { Song } from '@shared/music'
import { FREE_STATIONS, LIVE_TAGS, type LiveStation } from '@shared/webradio'
import { errorText, invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useOffline } from '@/lib/offline'
import { isPhone } from '@/lib/platform'
import { useSettings } from '@/stores/settings'
import { useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { MeshArt } from '@/components/art'
import { Chip } from '@/components/ui/button'
import { Switch } from '@/components/ui/controls'
import { Loader } from '@/components/ui/loader'
import { EmptyState } from '@/components/ui/misc'
import { Menu, Tooltip } from '@/components/ui/overlay'
import { NeedsPc } from '@/components/offline'
import { SongArt } from '../library/Cover'
import { toggleDislike, toggleLike } from '../library/ops'
import { PlaylistItems } from '../library/SongMenu'
import { useCurrentSongId, useIsPlaying, usePlayer, useSong } from '../player/store'
import { useRadioTab } from '../create/RadioForm'
import { artistStation, downloadWebSong, liveSong, startFreeStation, stopFreeRadio, toggleSavedStation, useFreeRadio, type FreeStation } from './free'
import { tasteOf } from './taste'

const start = (st: FreeStation): void => void startFreeStation(st).catch((err) => toast.error('Couldn’t tune in', errorText(err)))

export function RadioPage(): React.JSX.Element {
  const offline = useOffline((s) => s.offline)
  if (offline) return <NeedsPc className="h-full" title="Radio needs your PC" body="Free radio is found through your PC — reconnect to tune in. Songs you downloaded keep playing on this phone." />
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex max-w-[1100px] flex-col gap-6 px-5 pt-4 pb-28 max-md:px-4 max-md:pb-32">
        <Intro />
        <DownloadFolder />
        <OnNow />
        <Stations />
        <MakeYourOwn />
        <LiveRadio />
        <LikedOnRadio />
      </div>
    </div>
  )
}

function Intro(): React.JSX.Element {
  const only = useFreeRadio((s) => s.downloadableOnly)
  const set = useFreeRadio((s) => s.setDownloadableOnly)
  return (
    <div className="flex items-end gap-4 max-md:flex-col max-md:items-start max-md:gap-2.5">
      <div className="min-w-0 flex-1">
        <h1 className="text-[22px] font-semibold tracking-tight">Radio</h1>
        <p className="mt-0.5 text-[12.5px] text-fg-3">Free music from Audius and live stations from Radio Browser — no account. Like what you hear and For you learns your taste.</p>
      </div>
      <label className="flex shrink-0 items-center gap-2.5 text-[12px] text-fg-2">
        <span className="text-right max-md:text-left">
          <span className="block font-medium">Downloadable only</span>
          <span className="block text-[11px] text-fg-3">Tracks you can keep for offline</span>
        </span>
        <Switch checked={only} onChange={set} />
      </label>
    </div>
  )
}

/** Where downloads go: the library folder, or one the user picks (on the PC; phones download into the PC's). */
function DownloadFolder(): React.JSX.Element {
  const dir = useSettings((s) => s.settings?.radio?.downloadDir)
  const library = useSettings((s) => s.settings?.libraryDir)
  const update = useSettings((s) => s.update)
  const pick = async (): Promise<void> => {
    const p = await invoke('sys:pickFolder', { title: 'Choose where radio downloads go', defaultPath: dir || library }).catch(() => null)
    if (p) {
      await update({ radio: { downloadDir: p } })
      toast.success('Downloads go here now', p)
    }
  }
  return (
    <div className="flex items-center gap-2.5 rounded-xl bg-white/[0.03] px-3 py-2 text-[12px] max-md:flex-wrap">
      <FolderOpen className="size-4 shrink-0 text-fg-3" />
      <span className="shrink-0 text-fg-3">Downloads go to</span>
      <span className="min-w-0 flex-1 truncate font-medium text-fg-2" title={dir || library}>
        {dir || 'your Stitch library'}
      </span>
      {isPhone ? (
        <span className="shrink-0 text-[11px] text-fg-3">on your PC — change it there</span>
      ) : (
        <>
          {dir && (
            <button onClick={() => void invoke('sys:showInFolder', dir).catch(() => {})} className="clay-ghost h-7 shrink-0 rounded-full px-2.5 text-[11.5px] font-medium text-fg-3 hover:text-fg">
              Open
            </button>
          )}
          <button onClick={() => void pick()} className="clay-btn h-7 shrink-0 rounded-full px-3 text-[11.5px] font-semibold text-fg-2 hover:text-fg">
            {dir ? 'Change…' : 'Choose a folder…'}
          </button>
          {dir && (
            <Tooltip content="Save downloads in the Stitch library folder again">
              <button onClick={() => void update({ radio: { downloadDir: '' } })} className="clay-ghost h-7 shrink-0 rounded-full px-2.5 text-[11.5px] font-medium text-fg-3 hover:text-fg">
                Use the library
              </button>
            </Tooltip>
          )}
        </>
      )}
    </div>
  )
}

/** What's on the free radio right now, with what you can do with it. */
function OnNow(): React.JSX.Element | null {
  const station = useFreeRadio((s) => s.station)
  const radio = usePlayer((s) => s.radio)
  const playing = usePlayer((s) => s.playing)
  const song = useSong(useCurrentSongId())
  const saved = useCollection('radioStations')
  if (!station || !radio?.free || !song) return null
  const w = song.web
  const live = song.live
  const isSaved = !!live && saved.some((x) => x.id === live.id)
  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3, ease }} className="glass hairline flex items-center gap-4 rounded-[20px] p-3.5 max-md:flex-col max-md:items-stretch">
      <div className="flex min-w-0 flex-1 items-center gap-3.5">
        <SongArt song={song} className="size-16 shrink-0 rounded-2xl ring-1 ring-white/10" />
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-accent uppercase">
            <Radio className="size-3" /> {station.title}
            {live && <span className="rounded-full bg-danger/20 px-1.5 text-[9.5px] text-danger">Live</span>}
          </div>
          <div className="truncate text-[15px] font-semibold">{song.title}</div>
          <div className="truncate text-[12px] text-fg-3">{w ? `${w.artist}${w.genre ? ` · ${w.genre}` : ''}${w.downloadable ? '' : ' · streaming only'}` : song.description}</div>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        <RoundButton label={playing ? 'Pause' : 'Play'} onClick={() => usePlayer.getState().toggle()} accent>
          {playing ? <Pause className="size-4" /> : <Play className="size-4" />}
        </RoundButton>
        {w && (
          <>
            <RoundButton label={song.liked ? 'Unlike' : 'Like — For you learns from it'} on={song.liked} onClick={() => void toggleLike(song)}>
              <ThumbsUp className={cn('size-4', song.liked && 'fill-current')} />
            </RoundButton>
            <RoundButton
              label="Not for me — skip it, and less like it"
              onClick={() => {
                void toggleDislike(song)
                if (!song.disliked) usePlayer.getState().next()
              }}
            >
              <ThumbsDown className="size-4" />
            </RoundButton>
            <Menu
              side="top"
              align="end"
              trigger={
                <button aria-label="Add to a playlist" title="Add to a playlist" className="clay-btn grid size-10 place-items-center rounded-full text-fg-2 hover:text-fg">
                  <ListPlus className="size-4" />
                </button>
              }
            >
              <PlaylistItems songIds={[song.id]} />
            </Menu>
            <RoundButton label={song.assetId ? 'Downloaded — plays offline' : w.downloadable ? 'Download for offline' : `${w.artist} hasn’t allowed downloads`} on={!!song.assetId} disabled={!w.downloadable && !song.assetId} onClick={() => void downloadWebSong(song)}>
              <Download className="size-4" />
            </RoundButton>
            {artistStation(song) && station.kind !== 'artist' && (
              <RoundButton label={`A station of ${w.artist}`} onClick={() => start(artistStation(song)!)}>
                <Sparkles className="size-4" />
              </RoundButton>
            )}
          </>
        )}
        {live && (
          <RoundButton label={isSaved ? 'Saved — remove it' : 'Save this station'} on={isSaved} onClick={() => void toggleSavedStation(live)}>
            <Star className={cn('size-4', isSaved && 'fill-current')} />
          </RoundButton>
        )}
        {(w?.url || live?.homepage) && (
          <RoundButton label={w ? 'Open on Audius' : 'The station’s website'} onClick={() => void invoke('sys:openExternal', (w?.url ?? live?.homepage)!)}>
            <ExternalLink className="size-4" />
          </RoundButton>
        )}
        <RoundButton label="Stop the radio" onClick={stopFreeRadio}>
          <Square className="size-3.5" />
        </RoundButton>
      </div>
    </motion.div>
  )
}

function RoundButton({ label, onClick, children, on, accent, disabled }: { label: string; onClick: () => void; children: React.ReactNode; on?: boolean; accent?: boolean; disabled?: boolean }): React.JSX.Element {
  return (
    <Tooltip content={label}>
      <motion.button
        whileTap={disabled ? undefined : { scale: 0.92 }}
        transition={spring}
        aria-label={label}
        aria-pressed={on}
        data-on={on ? 'true' : undefined}
        disabled={disabled}
        onClick={onClick}
        className={cn('grid size-10 place-items-center rounded-full disabled:opacity-40', accent ? 'clay-accent bg-grad text-white' : 'clay-btn text-fg-2 hover:text-fg', on && 'glow-accent')}
      >
        {children}
      </motion.button>
    </Tooltip>
  )
}

function Section({ title, sub, children, right }: { title: string; sub?: string; children: React.ReactNode; right?: React.ReactNode }): React.JSX.Element {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-end gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold tracking-tight">{title}</h2>
          {sub && <p className="text-[12px] text-fg-3">{sub}</p>}
        </div>
        {right}
      </div>
      {children}
    </section>
  )
}

function Stations(): React.JSX.Element {
  const station = useFreeRadio((s) => s.station)
  const loading = useFreeRadio((s) => s.loading)
  const error = useFreeRadio((s) => s.error)
  const songs = useCollection('songs')
  const knows = useMemo(() => tasteOf(songs).known, [songs])
  const forYou: FreeStation = { kind: 'for-you', id: 'for-you', title: 'For you' }
  return (
    <Section title="Stations" sub="Free tracks from artists on Audius. Each station keeps going — new tracks join as it plays.">
      {error && <p className="text-[12px] text-danger">{error}</p>}
      <div className="grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-3 max-md:grid-cols-2">
        <StationTile st={forYou} blurb={knows ? 'Made from what you like and play' : 'Like a few tracks and it learns your taste'} on={station?.id === 'for-you'} busy={loading === 'for-you'} icon={<Heart />} />
        {FREE_STATIONS.map((s) => (
          <StationTile key={s.id} st={{ kind: 'genre', id: s.id, title: `${s.name} radio`, genre: s.genre }} name={s.name} blurb={s.blurb} on={station?.id === s.id} busy={loading === s.id} />
        ))}
      </div>
    </Section>
  )
}

function StationTile({ st, name, blurb, on, busy, icon }: { st: FreeStation; name?: string; blurb: string; on: boolean; busy: boolean; icon?: React.ReactNode }): React.JSX.Element {
  const playing = usePlayer((s) => s.playing)
  return (
    <motion.button
      whileTap={{ scale: 0.97 }}
      transition={spring}
      onClick={() => (on ? usePlayer.getState().toggle() : start(st))}
      aria-label={on ? `${st.title} — ${playing ? 'pause' : 'play'}` : `Play ${st.title}`}
      aria-pressed={on}
      className={cn('group relative aspect-[4/3] overflow-hidden rounded-2xl text-left ring-1 ring-white/10 transition-shadow', on && 'ring-2 ring-[color-mix(in_oklab,var(--accent)_70%,transparent)]')}
    >
      <MeshArt seed={`radio:${st.id}`} icon={icon} live={on && playing} className="absolute inset-0" />
      <div className="absolute inset-0 bg-[linear-gradient(to_top,rgb(0_0_0/0.65),transparent_65%)]" />
      <div className="absolute inset-x-3 bottom-2.5">
        <div className="text-[15px] font-semibold tracking-tight text-white">{name ?? st.title}</div>
        <div className="line-clamp-2 text-[11px] leading-snug text-white/70">{blurb}</div>
      </div>
      <div className="absolute top-2.5 right-2.5 grid size-8 place-items-center rounded-full bg-black/35 text-white backdrop-blur-sm transition-opacity group-hover:opacity-100 max-md:opacity-100 [&>svg]:size-3.5" style={{ opacity: on || busy ? 1 : undefined }}>
        {busy ? <Loader size={14} /> : on && playing ? <Pause /> : <Play />}
      </div>
      {on && <span className="absolute top-2.5 left-2.5 rounded-full bg-black/40 px-2 py-0.5 text-[10px] font-semibold tracking-wide text-white uppercase backdrop-blur-sm">On air</span>}
    </motion.button>
  )
}

function MakeYourOwn(): React.JSX.Element {
  const navigate = useNavigate()
  return (
    <div className="glass hairline flex items-center gap-4 rounded-[20px] p-3.5 max-md:flex-col max-md:items-start">
      <MeshArt seed="radio:ai" icon={<Wand2 />} live className="size-14 shrink-0 rounded-2xl" />
      <div className="min-w-0 flex-1">
        <div className="text-[14px] font-semibold">AI radio — songs nobody has heard yet</div>
        <div className="text-[12px] text-fg-3">Describe a station (or grow it from one of your songs) and Stitch writes and renders each next song while the one before plays.</div>
      </div>
      <button
        onClick={() => {
          useRadioTab.getState().set({ on: true })
          navigate('/studio/music')
        }}
        className="clay-btn h-10 shrink-0 rounded-full px-4 text-[12.5px] font-semibold text-fg-2 hover:text-fg"
      >
        Make a station
      </button>
    </div>
  )
}

function LiveRadio(): React.JSX.Element {
  const [tag, setTag] = useState(LIVE_TAGS[0].tag)
  const [list, setList] = useState<LiveStation[] | null>(null)
  const [error, setError] = useState<string>()
  const saved = useCollection('radioStations')
  const station = useFreeRadio((s) => s.station)
  useEffect(() => {
    let live = true
    setList(null)
    setError(undefined)
    invoke('radio:live', { tag, limit: 30 })
      .then((l) => live && setList(l))
      .catch((err) => live && setError(errorText(err)))
    return () => {
      live = false
    }
  }, [tag])
  const savedList = saved.map((x) => x.station)
  return (
    <Section title="Live radio" sub="Internet radio stations playing right now, from Radio Browser.">
      <div className="flex flex-wrap gap-1.5">
        {LIVE_TAGS.map((t) => (
          <Chip key={t.tag} active={t.tag === tag} onClick={() => setTag(t.tag)}>
            {t.name}
          </Chip>
        ))}
      </div>
      {savedList.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="label-caps">Saved stations</span>
          <StationList list={savedList} current={station?.kind === 'live' ? station.live.id : undefined} saved={saved.map((x) => x.id)} />
        </div>
      )}
      {error ? <p className="text-[12px] text-danger">{error}</p> : !list ? <div className="flex items-center gap-2 py-4 text-[12px] text-fg-3"><Loader size={14} /> Finding stations…</div> : list.length ? <StationList list={list} current={station?.kind === 'live' ? station.live.id : undefined} saved={saved.map((x) => x.id)} /> : <p className="text-[12px] text-fg-3">No stations for that right now.</p>}
    </Section>
  )
}

function StationList({ list, current, saved }: { list: LiveStation[]; current?: string; saved: string[] }): React.JSX.Element {
  const playing = usePlayer((s) => s.playing)
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-1.5 max-md:grid-cols-1">
      {list.map((s) => {
        const on = current === s.id
        return (
          <div key={s.id} className={cn('flex items-center gap-2.5 rounded-xl px-2 py-1.5 transition-colors', on ? 'bg-white/[0.07]' : 'hover:bg-white/[0.04]')}>
            <button
              onClick={() => (on ? usePlayer.getState().toggle() : start({ kind: 'live', id: `live-${s.id}`, title: s.name, live: s }))}
              aria-label={on && playing ? `Pause ${s.name}` : `Play ${s.name}`}
              className="relative size-10 shrink-0 overflow-hidden rounded-lg ring-1 ring-white/10"
            >
              <SongArt song={liveSong(s)} className="size-full" />
              <span className={cn('absolute inset-0 grid place-items-center bg-black/40 text-white transition-opacity [&>svg]:size-4', on ? 'opacity-100' : 'opacity-0 hover:opacity-100')}>{on && playing ? <Pause /> : <Play />}</span>
            </button>
            <div className="min-w-0 flex-1">
              <div className={cn('truncate text-[12.5px] font-medium', on && 'text-accent')}>{s.name}</div>
              <div className="truncate text-[11px] text-fg-3">{[s.country, s.codec, s.bitrate ? `${s.bitrate} kbps` : '', s.tags.slice(0, 3).join(', ')].filter(Boolean).join(' · ')}</div>
            </div>
            <Tooltip content={saved.includes(s.id) ? 'Remove from saved' : 'Save this station'}>
              <button onClick={() => void toggleSavedStation(s)} aria-label={saved.includes(s.id) ? 'Remove from saved' : 'Save this station'} aria-pressed={saved.includes(s.id)} className={cn('clay-ghost grid size-8 shrink-0 place-items-center rounded-full', saved.includes(s.id) ? 'glow-accent' : 'text-fg-3 hover:text-fg')}>
                <Star className={cn('size-3.5', saved.includes(s.id) && 'fill-current')} />
              </button>
            </Tooltip>
          </div>
        )
      })}
    </div>
  )
}

/** Tracks you liked on the radio (or downloaded): play them, download the rest. */
function LikedOnRadio(): React.JSX.Element {
  const songs = useCollection('songs')
  const liked = useMemo(() => songs.filter((s) => s.web && !s.trashedAt && (s.liked || s.assetId)).sort((a, b) => b.updatedAt - a.updatedAt), [songs])
  const can = liked.filter((s) => !s.assetId && s.web?.downloadable)
  return (
    <Section
      title="Kept from the radio"
      sub="Tracks you liked, saved to a playlist or downloaded. They’re in your library too."
      right={
        liked.length > 0 ? (
          <div className="flex items-center gap-1.5">
            {can.length > 0 && (
              <button onClick={() => can.forEach((s) => void downloadWebSong(s))} className="clay-btn flex h-8 items-center gap-1.5 rounded-full px-3 text-[12px] font-semibold text-fg-2 hover:text-fg">
                <Download className="size-3.5" /> Download {can.length}
              </button>
            )}
            <button onClick={() => usePlayer.getState().play(liked.map((s) => s.id), 0)} className="clay-btn flex h-8 items-center gap-1.5 rounded-full px-3 text-[12px] font-semibold text-fg-2 hover:text-fg">
              <Play className="size-3.5" /> Play all
            </button>
          </div>
        ) : undefined
      }
    >
      {liked.length ? (
        <div className="flex flex-col gap-0.5">
          {liked.slice(0, 50).map((s) => (
            <KeptRow key={s.id} song={s} list={liked} />
          ))}
        </div>
      ) : (
        <EmptyState icon={<ThumbsUp />} title="Nothing kept yet" body="Like a track while it plays — it lands here and in your library, and For you gets better." className="py-8" />
      )}
    </Section>
  )
}

function KeptRow({ song, list }: { song: Song; list: Song[] }): React.JSX.Element {
  const playing = useIsPlaying(song.id)
  const w = song.web!
  return (
    <div className="flex items-center gap-2.5 rounded-xl px-2 py-1.5 hover:bg-white/[0.04]">
      <button onClick={() => (playing ? usePlayer.getState().pause() : usePlayer.getState().play(list.map((s) => s.id), list.indexOf(song)))} aria-label={playing ? `Pause ${song.title}` : `Play ${song.title}`} className="relative size-10 shrink-0 overflow-hidden rounded-lg ring-1 ring-white/10">
        <SongArt song={song} className="size-full" />
        <span className={cn('absolute inset-0 grid place-items-center bg-black/40 text-white transition-opacity [&>svg]:size-4', playing ? 'opacity-100' : 'opacity-0 hover:opacity-100')}>{playing ? <Pause /> : <Play />}</span>
      </button>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[12.5px] font-medium">{song.title}</div>
        <div className="truncate text-[11px] text-fg-3">
          {w.artist}
          {w.genre ? ` · ${w.genre}` : ''}
          {song.assetId ? ' · downloaded' : w.downloadable ? '' : ' · streaming only'}
        </div>
      </div>
      {song.liked && <ThumbsUp className="size-3.5 shrink-0 fill-current text-accent" />}
      {!song.assetId && w.downloadable && (
        <Tooltip content="Download for offline">
          <button onClick={() => void downloadWebSong(song)} aria-label={`Download ${song.title}`} className="clay-ghost grid size-8 shrink-0 place-items-center rounded-full text-fg-3 hover:text-fg">
            <Download className="size-3.5" />
          </button>
        </Tooltip>
      )}
    </div>
  )
}
