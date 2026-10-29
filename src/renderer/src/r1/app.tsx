// Stitch on the Rabbit R1: a 240 × 282 page. Hold the side button to talk — to Stitch (Talk), as your move in a story
// (Stories), to describe a picture (Pictures). The wheel scrolls and picks, a click goes back, a shake makes another
// take of a picture. Everything runs on the PC; the R1 listens, shows and speaks.
import { useCallback, useEffect, useRef, useState } from 'react'
import { BookOpen, ChevronLeft, Image as ImageIcon, Music, Pause, Play, Settings, Sparkles, Square } from 'lucide-react'
import type { GenJob } from '@shared/types'
import type { MindThought } from '@shared/mind/view'
import type { R1Item, R1Live, R1Song, R1Story } from '@shared/r1'
import { MARK, MARK_STOPS } from '@/components/shell/logo-paths'
import { earsHere, listen, onButton, readPref, writePref, type R1Button, type Recording } from './device'
import { call, mediaUrl, onEvent, unpair, useR1Status as useLink, wantsWav } from './backend'
import { speaker, useSpeech, type VoiceChoice } from './speech'

type Screen = 'talk' | 'stories' | 'story' | 'pictures' | 'music' | 'thoughts' | 'settings'

/** What the Android app adds on an R1 (mobile `src/r1`): its own rows at the top of Settings. */
export const r1Slots: { settings?: React.ComponentType } = {}
type Handlers = Partial<Record<R1Button, () => void>>
type Hearing = 'idle' | 'listening' | 'hearing'

const cx = (...c: (string | false | null | undefined)[]): string => c.filter(Boolean).join(' ')
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

// ─── Hardware → the screen in front ──────────────────────────────────────────

const active: { current: Handlers } = { current: {} }

/** This screen's answer to the side button, the wheel and a shake (while it's the one shown). */
function useButtons(h: Handlers): void {
  const ref = useRef(h)
  ref.current = h
  useEffect(() => {
    const mine: Handlers = {}
    for (const k of ['click', 'holdStart', 'holdEnd', 'up', 'down', 'shake'] as R1Button[]) mine[k] = () => ref.current[k]?.()
    active.current = mine
    return () => {
      if (active.current === mine) active.current = {}
    }
  }, [])
}

/** Hold to talk: what they said, as text (heard on the PC, by rabbitOS, or typed when neither can listen). */
function useHold(onWords: (text: string) => void): { hearing: Hearing; error?: string; start: () => void; end: () => void } {
  const [hearing, setHearing] = useState<Hearing>('idle')
  const [error, setError] = useState<string>()
  const rec = useRef<Recording | null>(null)
  const words = useRef(onWords)
  words.current = onWords
  const start = useCallback(() => {
    if (rec.current) return
    speaker.stop()
    setError(undefined)
    const ears = earsHere()
    if (ears === 'none') {
      setError('This R1 can’t listen here — tap to type instead.')
      return
    }
    setHearing('listening')
    listen(ears, wantsWav())
      .then((r) => {
        rec.current = r
      })
      .catch((err) => {
        setHearing('idle')
        setError(errText(err))
      })
  }, [])
  const end = useCallback(() => {
    const r = rec.current
    if (!r) {
      // Released before the microphone opened.
      setTimeout(() => rec.current && end(), 150)
      return
    }
    rec.current = null
    setHearing('hearing')
    void (async () => {
      try {
        const got = await r.stop()
        const text = got.text ?? (got.audio ? (await call<{ text: string }>('r1:transcribe', got.audio.bytes, got.audio.mime)).text : '')
        setHearing('idle')
        if (text.trim()) words.current(text.trim())
        else setError('Didn’t catch that — hold the button and try again.')
      } catch (err) {
        setHearing('idle')
        setError(errText(err))
      }
    })()
  }, [])
  return { hearing, error, start, end }
}

// ─── Pieces ──────────────────────────────────────────────────────────────────

function Mark({ size = 20, className }: { size?: number; className?: string }): React.JSX.Element {
  return (
    <svg width={(size * MARK.w) / MARK.h} height={size} viewBox={`0 0 ${MARK.w} ${MARK.h}`} className={className} aria-hidden>
      <defs>
        <linearGradient id="r1-mark" x1="0" y1="0" x2="1" y2="1">
          {MARK_STOPS.map((c, i) => (
            <stop key={c} offset={i / (MARK_STOPS.length - 1)} stopColor={c} />
          ))}
        </linearGradient>
      </defs>
      <path d={MARK.d} fill="url(#r1-mark)" fillRule="evenodd" />
    </svg>
  )
}

function Header({ title, back, right }: { title?: string; back?: () => void; right?: React.ReactNode }): React.JSX.Element {
  const state = useLink((s) => s.state)
  return (
    <div className="r1-head">
      {back ? (
        <button className="r1-icon" onClick={back} aria-label="Back">
          <ChevronLeft size={16} />
        </button>
      ) : (
        <Mark size={18} />
      )}
      <div className="r1-title">{title ?? 'Stitch'}</div>
      <span className={cx('r1-dot', state === 'ready' ? 'on' : state === 'local' ? 'local' : state === 'offline' ? 'off' : 'wait')} title={state === 'local' ? 'On this R1' : state} />
      {right}
    </div>
  )
}

/** The lists' wheel: the picked row follows it and stays in view. */
function useWheelPick(count: number): [number, (i: number) => void, Handlers] {
  const [i, setI] = useState(0)
  useEffect(() => {
    if (i >= count) setI(Math.max(0, count - 1))
  }, [count, i])
  useEffect(() => {
    document.querySelector(`[data-pick="${i}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [i])
  return [i, setI, { up: () => setI((x) => Math.max(0, x - 1)), down: () => setI((x) => Math.min(count - 1, x + 1)) }]
}

function scrollBy(el: HTMLElement | null, dy: number): void {
  el?.scrollBy({ top: dy, behavior: 'smooth' })
}

function HoldHint({ hearing, error, idle }: { hearing: Hearing; error?: string; idle: string }): React.JSX.Element {
  return <div className={cx('r1-hint', error && 'err')}>{error ?? (hearing === 'listening' ? 'Listening — let go when you’re done' : hearing === 'hearing' ? 'Hearing you…' : idle)}</div>
}

// ─── Talk ────────────────────────────────────────────────────────────────────

function Talk({ go }: { go: (s: Screen) => void }): React.JSX.Element {
  const [chatId, setChatId] = useState<string | undefined>(() => readPref<string | undefined>('chat', undefined))
  const [you, setYou] = useState('')
  const [reply, setReply] = useState(() => readPref('lastReply', ''))
  const [phase, setPhase] = useState<'idle' | 'thinking' | 'writing'>('idle')
  const [made, setMade] = useState<string[]>([])
  const [typed, setTyped] = useState<string | null>(null)
  const speaking = useSpeech((s) => s.speaking)
  const body = useRef<HTMLDivElement>(null)
  const chatRef = useRef(chatId)
  chatRef.current = chatId

  useEffect(
    () =>
      onEvent<R1Live>('r1:reply', (live) => {
        if (live.chatId !== chatRef.current) return
        if (live.text) setReply(live.text)
        speaker.follow(live.text, !!live.done)
        if (live.assets?.length) setMade(live.assets)
        if (live.done) {
          setPhase('idle')
          if (live.error) setReply(`⚠ ${live.error}`)
          else writePref('lastReply', live.text)
        } else setPhase(live.writing ? 'writing' : 'thinking')
      }),
    []
  )

  const say = useCallback(async (text: string) => {
    setYou(text)
    setReply('')
    setMade([])
    setPhase('thinking')
    speaker.begin()
    try {
      const r = await call<{ chatId: string }>('r1:say', { text, chatId: chatRef.current })
      if (r.chatId !== chatRef.current) {
        setChatId(r.chatId)
        writePref('chat', r.chatId)
      }
    } catch (err) {
      setPhase('idle')
      setReply(`⚠ ${errText(err)}`)
    }
  }, [])
  const hold = useHold((t) => void say(t))
  useButtons({
    holdStart: hold.start,
    holdEnd: hold.end,
    click: () => (speaking ? speaker.stop() : phase !== 'idle' && chatRef.current ? void call('r1:stop', chatRef.current).catch(() => {}) : undefined),
    up: () => scrollBy(body.current, -48),
    down: () => scrollBy(body.current, 48)
  })

  const orb = hold.hearing !== 'idle' ? 'listening' : phase !== 'idle' ? 'thinking' : speaking ? 'speaking' : 'idle'
  return (
    <div className="r1-screen">
      <Header right={<button className="r1-icon" onClick={() => go('settings')} aria-label="Settings"><Settings size={14} /></button>} />
      <div className="r1-talk" ref={body}>
        <div className={cx('r1-orb', orb)}>
          <span className="ring" />
          <Mark size={40} />
        </div>
        {you && <div className="r1-you">“{you}”</div>}
        {reply ? (
          <div className={cx('r1-reply', reply.startsWith('⚠') && 'err')}>{reply}</div>
        ) : phase !== 'idle' ? (
          <div className="r1-reply dim">Thinking…</div>
        ) : null}
        {made.length > 0 && (
          <div className="r1-made">
            {made.slice(0, 4).map((id) => (
              <MadeThumb key={id} id={id} />
            ))}
          </div>
        )}
        {typed !== null && (
          <form
            className="r1-type"
            onSubmit={(e) => {
              e.preventDefault()
              const t = typed.trim()
              setTyped(null)
              if (t) void say(t)
            }}
          >
            <input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Type to Stitch…" />
          </form>
        )}
      </div>
      <div onClick={() => hold.error && setTyped('')}>
        <HoldHint hearing={hold.hearing} error={hold.error} idle={phase !== 'idle' ? 'Click to stop · hold to talk over it' : speaking ? 'Click to stop talking' : 'Hold the side button and talk'} />
      </div>
      <div className="r1-nav">
        <button onClick={() => go('stories')} aria-label="Stories">
          <BookOpen size={16} />
        </button>
        <button onClick={() => go('pictures')} aria-label="Pictures">
          <ImageIcon size={16} />
        </button>
        <button onClick={() => go('music')} aria-label="Music">
          <Music size={16} />
        </button>
        <button onClick={() => go('thoughts')} aria-label="Thoughts">
          <Sparkles size={16} />
        </button>
      </div>
    </div>
  )
}

/** A picture (or clip) a reply made. */
function MadeThumb({ id }: { id: string }): React.JSX.Element | null {
  const [path, setPath] = useState<string>()
  useEffect(() => {
    void call<{ path?: string; kind?: string } | null>('db:get', 'assets', id).then((a) => a?.kind === 'image' && setPath(a.path))
  }, [id])
  const src = mediaUrl(path, 160)
  return src ? <img src={src} alt="" /> : null
}

// ─── Stories ─────────────────────────────────────────────────────────────────

function Stories({ go, open }: { go: (s: Screen) => void; open: (id: string) => void }): React.JSX.Element {
  const [list, setList] = useState<R1Story[] | null>(null)
  const [error, setError] = useState<string>()
  useEffect(() => {
    call<R1Story[]>('r1:stories').then(setList, (e) => setError(errText(e)))
  }, [])
  const [pick, , wheel] = useWheelPick(list?.length ?? 0)
  useButtons({ ...wheel, click: () => go('talk'), holdStart: () => list?.[pick] && open(list[pick].id) })
  return (
    <div className="r1-screen">
      <Header title="Stories" back={() => go('talk')} />
      <div className="r1-list">
        {error && <div className="r1-empty err">{error}</div>}
        {list && !list.length && <div className="r1-empty">No stories yet — start one on your PC or phone.</div>}
        {!list && !error && <div className="r1-empty">Loading…</div>}
        {list?.map((s, i) => (
          <button key={s.id} data-pick={i} className={cx('r1-row', i === pick && 'on')} onClick={() => open(s.id)}>
            {s.cover ? <img src={mediaUrl(s.cover, 96)} alt="" /> : <span className="r1-art" />}
            <span className="r1-row-text">
              <b>{s.title}</b>
              {s.last && <em>{s.last}</em>}
            </span>
          </button>
        ))}
      </div>
      <div className="r1-hint">Wheel to pick · tap to play</div>
    </div>
  )
}

type StoryView = { id: string; title: string; cover?: string; turns: { id: string; type: string; text: string; still?: string }[] }

/** What they said, as a story move: "say …" speaks, "go on" lets it continue, "undo" / "try again" as they sound. */
function storyMove(text: string): { mode: string; text?: string } {
  const t = text.trim()
  if (/^(go on|continue|keep going|next|and then)\W*$/i.test(t)) return { mode: 'continue' }
  if (/^(undo|take (that|it) back)\W*$/i.test(t)) return { mode: 'undo' }
  if (/^(try again|retry|redo( that)?)\W*$/i.test(t)) return { mode: 'retry' }
  const said = /^(?:i\s+)?say[s,:]?\s+(.+)/i.exec(t)
  if (said) return { mode: 'say', text: said[1].replace(/^["“]|["”]$/g, '') }
  return { mode: 'do', text: t.replace(/^i\s+/i, '') }
}

function Story({ id, go }: { id: string; go: (s: Screen) => void }): React.JSX.Element {
  const [story, setStory] = useState<StoryView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const body = useRef<HTMLDivElement>(null)
  const load = useCallback(() => call<StoryView | null>('r1:story', id).then((s) => s && setStory(s)), [id])
  useEffect(() => {
    void load().catch((e) => setError(errText(e)))
  }, [load])
  // The still of the newest passage comes a while after the words: look again for a minute.
  useEffect(() => {
    const last = story?.turns[story.turns.length - 1]
    if (!last || last.still || last.type === 'do' || last.type === 'say') return
    const t = setTimeout(() => void load().catch(() => {}), 5000)
    return () => clearTimeout(t)
  }, [story, load])
  useEffect(() => {
    body.current?.scrollTo({ top: body.current.scrollHeight })
  }, [story?.turns.length])

  const play = useCallback(
    async (said: string) => {
      const move = storyMove(said)
      setBusy(true)
      setError(undefined)
      try {
        const r = await call<{ text: string; isError?: boolean }>('r1:tool', 'story_turn', { adventure: id, mode: move.mode, ...(move.text ? { text: move.text } : {}) })
        const out = JSON.parse(r.text) as { passage?: string; error?: string; note?: string }
        if (r.isError || out.error) throw new Error(out.error ?? 'The story couldn’t go on')
        await load()
        if (out.passage) {
          speaker.begin()
          speaker.say(out.passage)
        }
      } catch (err) {
        setError(errText(err))
      } finally {
        setBusy(false)
      }
    },
    [id, load]
  )
  const hold = useHold((t) => void play(t))
  useButtons({ holdStart: hold.start, holdEnd: hold.end, click: () => (speaker.stop(), go('stories')), up: () => scrollBy(body.current, -60), down: () => scrollBy(body.current, 60) })
  const still = [...(story?.turns ?? [])].reverse().find((t) => t.still)?.still ?? story?.cover
  return (
    <div className="r1-screen">
      <Header title={story?.title ?? 'Story'} back={() => (speaker.stop(), go('stories'))} />
      <div className="r1-story" ref={body}>
        {still && <img className="r1-still" src={mediaUrl(still, 480)} alt="" />}
        {story?.turns.map((t) => (
          <p key={t.id} className={cx(t.type === 'do' || t.type === 'say' ? 'you' : 'tale')}>
            {t.type === 'say' ? `You say “${t.text}”` : t.type === 'do' ? `You ${t.text.replace(/^you\s+/i, '')}` : t.text}
          </p>
        ))}
        {busy && <p className="tale dim">The story goes on…</p>}
        {error && <p className="tale err">{error}</p>}
      </div>
      <HoldHint hearing={hold.hearing} error={hold.error} idle={busy ? 'Writing the next part…' : 'Hold and say what you do · “say …” · “go on”'} />
    </div>
  )
}

// ─── Pictures ────────────────────────────────────────────────────────────────

function Pictures({ go }: { go: (s: Screen) => void }): React.JSX.Element {
  const [items, setItems] = useState<R1Item[]>([])
  const [view, setView] = useState<R1Item | null>(null)
  const [making, setMaking] = useState<{ prompt: string; jobs: string[]; progress?: number; preview?: string } | null>(null)
  const [error, setError] = useState<string>()
  const lastPrompt = useRef(readPref('lastPrompt', ''))
  const grid = useRef<HTMLDivElement>(null)
  const load = useCallback(() => call<R1Item[]>('r1:recent', { kind: 'image', limit: 30 }).then(setItems), [])
  useEffect(() => {
    void load().catch((e) => setError(errText(e)))
  }, [load])
  useEffect(
    () =>
      onEvent<GenJob>('gen:job', (job) => {
        setMaking((m) => {
          if (!m || !m.jobs.includes(job.id)) return m
          if (job.status === 'error' || job.status === 'canceled') {
            setError(job.error || 'The picture didn’t come out')
            return null
          }
          if (job.status === 'done') {
            void load().then(() => {
              const id = job.outputs[0]
              if (id) void call<R1Item | null>('db:get', 'assets', id).then((a) => a && setView({ ...a, kind: 'image' }))
            })
            return null
          }
          return { ...m, progress: job.progress ? job.progress.value / Math.max(1, job.progress.max) : m.progress, preview: job.preview ?? m.preview }
        })
      }),
    [load]
  )
  const make = useCallback(async (prompt: string) => {
    lastPrompt.current = prompt
    writePref('lastPrompt', prompt)
    setError(undefined)
    setView(null)
    setMaking({ prompt, jobs: [] })
    try {
      const r = await call<{ text: string; isError?: boolean; jobIds?: string[] }>('r1:tool', 'generate_image', { prompt })
      if (r.isError || !r.jobIds?.length) throw new Error((JSON.parse(r.text) as { error?: string }).error ?? 'Couldn’t start the picture')
      setMaking((m) => (m ? { ...m, jobs: r.jobIds! } : m))
    } catch (err) {
      setMaking(null)
      setError(errText(err))
    }
  }, [])
  const hold = useHold((t) => void make(t))
  const [pick, setPick] = useState(0)
  useButtons({
    holdStart: hold.start,
    holdEnd: hold.end,
    click: () => (view ? setView(null) : go('talk')),
    shake: () => lastPrompt.current && !making && void make(lastPrompt.current),
    up: () => (view ? setView(items[Math.max(0, items.indexOf(view) - 1)] ?? view) : (setPick((p) => Math.max(0, p - 2)), scrollBy(grid.current, -80))),
    down: () => (view ? setView(items[Math.min(items.length - 1, items.indexOf(view) + 1)] ?? view) : (setPick((p) => Math.min(items.length - 1, p + 2)), scrollBy(grid.current, 80)))
  })
  return (
    <div className="r1-screen">
      <Header title="Pictures" back={() => (view ? setView(null) : go('talk'))} />
      {view ? (
        <div className="r1-view" onClick={() => setView(null)}>
          <img src={mediaUrl(view.path, 480)} alt="" />
          {view.prompt && <div className="r1-cap">{view.prompt}</div>}
        </div>
      ) : making ? (
        <div className="r1-making">
          {making.preview ? <img src={making.preview} alt="" /> : <div className="r1-orb thinking"><span className="ring" /><Mark size={36} /></div>}
          <div className="r1-bar">
            <span style={{ transform: `scaleX(${making.progress ?? 0.04})` }} />
          </div>
          <div className="r1-cap">{making.prompt}</div>
        </div>
      ) : (
        <div className="r1-grid" ref={grid}>
          {error && <div className="r1-empty err">{error}</div>}
          {!items.length && !error && <div className="r1-empty">Hold the button and describe a picture.</div>}
          {items.map((it, i) => (
            <button key={it.id} className={cx(i === pick && 'on')} onClick={() => setView(it)}>
              <img src={mediaUrl(it.path, 160)} alt="" loading="lazy" />
            </button>
          ))}
        </div>
      )}
      <HoldHint hearing={hold.hearing} error={hold.error} idle={making ? 'Making it on your PC…' : view ? 'Wheel for the next · shake for another take' : 'Hold and describe a picture'} />
    </div>
  )
}

// ─── Music ───────────────────────────────────────────────────────────────────

const player = typeof Audio !== 'undefined' ? new Audio() : null

function MusicScreen({ go }: { go: (s: Screen) => void }): React.JSX.Element {
  const [songs, setSongs] = useState<R1Song[] | null>(null)
  const [error, setError] = useState<string>()
  const [now, setNow] = useState<R1Song | null>(null)
  const [playing, setPlaying] = useState(!!player && !player.paused)
  useEffect(() => {
    call<R1Song[]>('r1:songs').then(setSongs, (e) => setError(errText(e)))
    if (!player) return
    const sync = (): void => setPlaying(!player.paused)
    player.addEventListener('play', sync)
    player.addEventListener('pause', sync)
    return () => {
      player.removeEventListener('play', sync)
      player.removeEventListener('pause', sync)
    }
  }, [])
  const start = (s: R1Song): void => {
    if (!player) return
    speaker.stop()
    setNow(s)
    player.src = mediaUrl(s.path) ?? ''
    void player.play().catch((e) => setError(errText(e)))
  }
  const [pick, , wheel] = useWheelPick(songs?.length ?? 0)
  useButtons({ ...wheel, click: () => go('talk'), holdStart: () => songs?.[pick] && start(songs[pick]) })
  return (
    <div className="r1-screen">
      <Header title="Music" back={() => go('talk')} />
      <div className="r1-list">
        {error && <div className="r1-empty err">{error}</div>}
        {songs && !songs.length && <div className="r1-empty">No songs yet — make some in the music studio.</div>}
        {songs?.map((s, i) => (
          <button key={s.id} data-pick={i} className={cx('r1-row', i === pick && 'on', now?.id === s.id && 'now')} onClick={() => start(s)}>
            {s.cover ? <img src={mediaUrl(s.cover, 96)} alt="" /> : <span className="r1-art" />}
            <span className="r1-row-text">
              <b>{s.title}</b>
              {s.style && <em>{s.style}</em>}
            </span>
          </button>
        ))}
      </div>
      {now ? (
        <div className="r1-player">
          <span className="r1-row-text">
            <b>{now.title}</b>
          </span>
          <button className="r1-icon" onClick={() => (player?.paused ? void player.play() : player?.pause())} aria-label={playing ? 'Pause' : 'Play'}>
            {playing ? <Pause size={14} /> : <Play size={14} />}
          </button>
          <button className="r1-icon" onClick={() => (player?.pause(), setNow(null))} aria-label="Stop">
            <Square size={12} />
          </button>
        </div>
      ) : (
        <div className="r1-hint">Wheel to pick · tap to play</div>
      )}
    </div>
  )
}

// ─── Thoughts ────────────────────────────────────────────────────────────────

function Thoughts({ go }: { go: (s: Screen) => void }): React.JSX.Element {
  const [list, setList] = useState<MindThought[] | null>(null)
  const [error, setError] = useState<string>()
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    call<MindThought[]>('mind:thoughts', 0).then((t) => setList([...t].sort((a, b) => b.at - a.at)), (e) => setError(errText(e)))
    return onEvent<MindThought>('mind:thought', (t) => {
      setList((l) => [t, ...(l ?? []).filter((x) => x.id !== t.id)])
      speaker.say(t.text)
    })
  }, [])
  useButtons({ click: () => (speaker.stop(), go('talk')), up: () => scrollBy(body.current, -60), down: () => scrollBy(body.current, 60), holdStart: () => list?.[0] && speaker.say(list[0].text) })
  return (
    <div className="r1-screen">
      <Header title="Thoughts" back={() => go('talk')} />
      <div className="r1-story" ref={body}>
        {error && <p className="tale err">{error}</p>}
        {list && !list.length && <p className="tale dim">Nothing yet. With Stitch’s mind on (Mind on your PC), the thoughts it shares show here.</p>}
        {list?.map((t) => (
          <p key={t.id} className="tale">
            <span className="r1-when">{new Date(t.at).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}</span>
            {t.text}
          </p>
        ))}
      </div>
      <div className="r1-hint">Hold to hear the newest</div>
    </div>
  )
}

// ─── Settings ────────────────────────────────────────────────────────────────

function SettingsScreen({ go }: { go: (s: Screen) => void }): React.JSX.Element {
  const pc = useLink((s) => s.pcName)
  const state = useLink((s) => s.state)
  const [voice, setVoice] = useState<VoiceChoice>(speaker.voice)
  const note = useSpeech((s) => s.note)
  const ears = earsHere()
  const options: VoiceChoice[] = ['stitch', 'r1']
  const [pick, setPick] = useState(0)
  const pickVoice = (v: VoiceChoice): void => {
    speaker.voice = v
    writePref('voice', v)
    setVoice(v)
    speaker.begin()
    speaker.say(v === 'stitch' ? 'This is how I sound.' : 'This is the R1’s own voice.')
  }
  useButtons({ click: () => go('talk'), up: () => setPick((p) => Math.max(0, p - 1)), down: () => setPick((p) => Math.min(3, p + 1)), holdStart: () => (pick < 2 ? pickVoice(options[pick]) : undefined) })
  return (
    <div className="r1-screen">
      <Header title="Settings" back={() => go('talk')} />
      <div className="r1-list">
        {r1Slots.settings && <r1Slots.settings />}
        <div className="r1-label">Replies in</div>
        {options.map((v, i) => (
          <button key={v} data-pick={i} className={cx('r1-row small', voice === v && 'now', pick === i && 'on')} onClick={() => pickVoice(v)}>
            <span className="r1-row-text">
              <b>{v === 'stitch' ? 'Stitch’s voice' : 'The R1’s voice'}</b>
              <em>{v === 'stitch' ? 'Made on your PC — your default voice' : 'Spoken by the R1, a little quicker'}</em>
            </span>
          </button>
        ))}
        {note && voice === 'stitch' && <div className="r1-empty err">{note}</div>}
        <div className="r1-label">Listening</div>
        <div className="r1-note">{ears === 'stitch' ? 'Your PC hears you (Stitch’s own speech-to-text).' : ears === 'rabbit' ? 'The R1 hears you (rabbit’s speech-to-text). Set the R1 up through Access from anywhere (https) for your PC to hear you instead.' : 'This R1 can’t listen here — tap the hint on Talk to type.'}</div>
        <button
          data-pick={2}
          className={cx('r1-row small', pick === 2 && 'on')}
          onClick={async () => {
            const r = await call<{ chatId: string }>('r1:chat', true)
            writePref('chat', r.chatId)
            writePref('lastReply', '')
            location.reload()
          }}
        >
          <span className="r1-row-text">
            <b>New conversation</b>
          </span>
        </button>
        {(state !== 'local' || pc) && (
          <button data-pick={3} className={cx('r1-row small danger', pick === 3 && 'on')} onClick={() => void unpair()}>
            <span className="r1-row-text">
              <b>Unpair from {pc ?? 'the PC'}</b>
            </span>
          </button>
        )}
      </div>
      <div className="r1-hint">{state === 'ready' ? `Connected to ${pc ?? 'your PC'}` : state === 'local' ? 'Running on this R1' : 'Not connected to your PC'}</div>
    </div>
  )
}

// ─── The app ─────────────────────────────────────────────────────────────────

function Unpaired(): React.JSX.Element {
  const error = useLink((s) => s.error)
  const state = useLink((s) => s.state)
  return (
    <div className="r1-screen center">
      <Mark size={54} />
      <div className="r1-big">{state === 'pairing' ? 'Pairing…' : 'Not paired'}</div>
      {state !== 'pairing' && <p className="r1-note">{error ?? 'On your PC open Settings → Phone → Add a Rabbit R1, then scan the code with this R1.'}</p>}
    </div>
  )
}

export function R1App(): React.JSX.Element {
  const state = useLink((s) => s.state)
  const pc = useLink((s) => s.pcName)
  const [screen, setScreen] = useState<Screen>('talk')
  const [story, setStory] = useState<string | null>(null)
  useEffect(() => {
    speaker.voice = readPref<VoiceChoice>('voice', 'stitch')
    return onButton((b) => active.current[b]?.())
  }, [])
  if (state === 'unpaired' || state === 'pairing') return <Unpaired />
  const go = (s: Screen): void => setScreen(s)
  return (
    <>
      {screen === 'talk' && <Talk go={go} />}
      {screen === 'stories' && <Stories go={go} open={(id) => (setStory(id), setScreen('story'))} />}
      {screen === 'story' && story && <Story id={story} go={go} />}
      {screen === 'pictures' && <Pictures go={go} />}
      {screen === 'music' && <MusicScreen go={go} />}
      {screen === 'thoughts' && <Thoughts go={go} />}
      {screen === 'settings' && <SettingsScreen go={go} />}
      {state !== 'ready' && state !== 'local' && <div className="r1-banner">{state === 'offline' ? `Can’t reach ${pc ?? 'your PC'} — trying again…` : 'Connecting…'}</div>}
    </>
  )
}
