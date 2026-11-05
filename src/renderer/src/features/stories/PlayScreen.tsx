import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useNavigate, useParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { FastForward } from 'lucide-react'
import type { Adventure, Character, Scenario } from '@shared/types'
import { onColor } from '@shared/theme'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/misc'
import { AssetLightbox } from '@/components/media'
import { AdventureScope } from '@/components/nsfw'
import { errorText, fileUrl } from '@/lib/api'
import { accentsForBackground } from '@/lib/theme'
import { ease, spring, springSoft } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import type { LlmChoice } from '@/lib/llm'
import { db, useCollection, useCollectionLoaded, useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'
import { StoryStyles } from './components/StoryStyles'
import { LogoMark } from '@/components/shell/logo'
import { useCastSync } from './components/cast'
import { useStoryCharacters } from './engine/story-characters'
import { finalizeAdventure, needsSetup } from './engine/adventure'
import { settingsForModel } from './engine/defaults'
import type { StartPlayer } from './engine/player'
import { addToCast } from './engine/cast'
import { storyModel } from './engine/llm'
import { infoPanelPatch, trackLatest, useStoryCommands } from './engine/game'
import { repliesFor } from './engine/direction'
import { buildTimeline } from './engine/media'
import { useAutosave } from './hooks'
import { storyFont, themeDef } from './themes'
import { ThemeCtx } from './play/bits'
import { CommandBar } from './play/CommandBar'
import { InspectDialog } from './play/InspectDialog'
import { LoadingScreen } from './play/LoadingScreen'
import { SidePanel } from './play/SidePanel'
import { StartFlow } from './play/StartFlow'
import { StoryView } from './play/StoryView'
import { InfoPanelSwitch } from './play/GameCards'
import { TopBar } from './play/TopBar'
import { useBarAutoHide } from './play/useBarAutoHide'
import { usePlay } from './play/usePlay'

/** Accent colours sampled from the cover, for the Dynamic theme. */
function useCoverAccents(assetId: string | undefined): CSSProperties {
  const asset = useDoc('assets', assetId)
  const path = asset?.kind === 'video' ? asset.thumbPath : asset?.path
  const [acc, setAcc] = useState<{ accent: string; accent2: string } | null>(null)
  useEffect(() => {
    if (!path) {
      setAcc(null)
      return
    }
    let alive = true
    void accentsForBackground({ type: 'image', path, dim: 0, blur: 0 }).then((r) => alive && setAcc(r ? { accent: r.accent, accent2: r.accent2 } : null))
    return () => {
      alive = false
    }
  }, [path])
  // Fall back to the app's live accents so previews inside other themes stay correct.
  const root = getComputedStyle(document.documentElement)
  const accent = acc?.accent ?? (root.getPropertyValue('--accent').trim() || '#f08a6c')
  const accent2 = acc?.accent2 ?? (root.getPropertyValue('--accent-2').trim() || '#8c84e6')
  return { '--accent': accent, '--accent-2': accent2, '--accent-fg': onColor(accent) } as CSSProperties
}

function useWidth(): number {
  const [w, setW] = useState(() => window.innerWidth)
  useEffect(() => {
    const on = (): void => setW(window.innerWidth)
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  return w
}

// Phone fades: clear of the status bar + top buttons, and of the docked command bar.
const PHONE_MASK = 'linear-gradient(to bottom, transparent calc(var(--sat, 0px) + 58px), black calc(var(--sat, 0px) + 108px), black calc(100% - var(--sab, 0px) - 128px), transparent calc(100% - var(--sab, 0px) - 64px))'
const PHONE_MASK_SETUP = 'linear-gradient(to bottom, transparent calc(var(--sat, 0px) + 16px), black calc(var(--sat, 0px) + 76px))'

function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'BUTTON' || t.tagName === 'SELECT' || t.isContentEditable || !!t.closest('[role="dialog"],[role="menu"]'))
}

/** Keyed by id so switching adventures never carries state across. The story's own pictures never blur in here. */
export function PlayScreen(): React.JSX.Element {
  const { id } = useParams()
  return (
    <AdventureScope id={id}>
      <Play key={id} id={id} />
    </AdventureScope>
  )
}

function Play({ id }: { id: string | undefined }): React.JSX.Element {
  const navigate = useNavigate()
  const advLoaded = useCollectionLoaded('adventures')
  const scenariosLoaded = useCollectionLoaded('scenarios')
  useCollection('characters')
  useCollection('assets')
  useCollection('connectors')
  const { value: adv, change, flush } = useAutosave('adventures', id)
  const scenario = useDoc('scenarios', adv?.scenarioId)
  const ctl = usePlay(id, flush)
  // The info panel's switch (the box's Hide, Storytelling, the Game tab): through the screen's own pending edits; a box
  // just set up reads the latest passage once it's written.
  const setInfoPanel = useCallback(
    (on: boolean) => {
      change((cur) => infoPanelPatch(cur, on))
      if (on && id)
        void flush().then(() => {
          const cur = db.get('adventures', id)
          if (cur) trackLatest(cur)
        })
    },
    [change, flush, id]
  )

  const [minDelay, setMinDelay] = useState(true)
  const [panel, setPanel] = useState(false)
  const [input, setInput] = useState(false)
  const [lightbox, setLightbox] = useState<string | null>(null)
  const [inspect, setInspect] = useState(false)
  const [studioBusy, setStudioBusy] = useState(false)
  const [draft, setDraft] = useState(false)
  const [typing, setTyping] = useState(false)
  // Slash commands for the turn bar; "Make your own commands…" opens the side panel's Game section.
  const commands = useStoryCommands(adv)
  const storyCommandIds = useMemo(() => new Set((adv?.game?.commands ?? []).map((c) => c.id)), [adv?.game?.commands])
  const [gameTick, setGameTick] = useState(0)
  const scroller = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const width = useWidth()
  const compact = useCompact()
  const dynamicVars = useCoverAccents(adv?.coverAssetId)
  const cover = useDoc('assets', adv?.coverAssetId)

  useEffect(() => {
    const t = setTimeout(() => setMinDelay(false), 1400)
    return () => clearTimeout(t)
  }, [])

  // Mark as played.
  useEffect(() => {
    if (adv?.id) void db.patch('adventures', adv.id, { lastPlayedAt: Date.now() })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adv?.id])

  const phase: 'loading' | 'missing' | 'setup' | 'play' =
    !advLoaded || !scenariosLoaded || minDelay ? 'loading' : !adv ? 'missing' : adv.actions.length === 0 && scenario && needsSetup(scenario, adv) ? 'setup' : 'play'

  // Keep the newest text in view while it streams (unless the reader scrolled up).
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !pinned.current) return
    el.scrollTop = el.scrollHeight
  }, [ctl.streaming?.text, adv?.actions.length, phase])

  // Phones: the WebView shrinks when the keyboard opens — keep the newest text above the input.
  useEffect(() => {
    const el = scroller.current
    if (!compact || !el) return
    const ro = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [compact, phase])

  // Scrolling back to read slides the turn bar away (unless the input is sticky).
  const bar = useBarAutoHide({
    scroller,
    enabled: phase === 'play' && !adv?.settings.stickyInput,
    hold: input || typing || draft || ctl.busy,
    reveal: adv?.actions.length
  })

  const onScroll = (): void => {
    const el = scroller.current
    if (!el) return
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140
    bar.onScroll()
  }

  // Cast cards that follow their character stay in step with profile edits.
  useCastSync(adv?.cards, (fn) => change((cur) => ({ cards: fn(cur.cards) })))
  // Story characters: cards made into characters (automatically if the story says so), kept in step with the story.
  useStoryCharacters('adventures', adv, change)
  const addCast = useCallback(
    (characters: Character[], announce: boolean) => {
      change((cur) => ({ cards: addToCast(cur.cards, characters) }))
      if (announce) void ctl.announce(characters.map((c) => c.name.trim()).filter(Boolean))
      toast.success(characters.length === 1 ? `${characters[0].name} joined the story` : `${characters.length} characters joined the story`)
    },
    [change, ctl]
  )

  // Keyboard: Enter opens the turn input, Esc closes things, Ctrl+Z / Ctrl+Y undo/redo.
  useEffect(() => {
    if (phase !== 'play') return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        if (input) setInput(false)
        else if (panel) setPanel(false)
        return
      }
      if (isTyping(e)) return
      if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !input && !ctl.busy) {
        e.preventDefault()
        setInput(true)
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault()
        void ctl.undo()
      } else if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) {
        e.preventDefault()
        void ctl.redo()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [phase, input, panel, ctl])

  const setupDone = useCallback(
    async (resolved: Scenario, values: Record<string, string>, player: StartPlayer, cast: Character[] = []) => {
      const cur = id ? db.get('adventures', id) : undefined
      if (!cur) return
      const done = finalizeAdventure(cur, resolved, values, player)
      const next = cast.length ? { ...done, cards: addToCast(done.cards, cast) } : done
      await db.put('adventures', next)
      if (resolved.openingType === 'characterCreator' || !next.actions.length) setTimeout(() => void ctl.generateOpening(), 450)
    },
    [id, ctl]
  )

  const sendToStudio = async (): Promise<void> => {
    if (!adv) return
    setStudioBusy(true)
    try {
      await flush()
      const tl = await buildTimeline(db.get('adventures', adv.id) ?? adv)
      navigate(`/studio/${tl.id}`)
    } catch (err) {
      toast.error('Could not build the timeline', errorText(err))
      setStudioBusy(false)
    }
  }

  const theme = themeDef(adv?.settings.theme)
  const vars = (theme.id === 'dynamic' ? { ...dynamicVars, ...theme.vars } : theme.vars) as CSSProperties
  const colW = Math.min(820, width - 48)
  const left = (width - colW) / 2
  const overlap = left + colW - (width - 400 - 24)
  const shift = panel && phase === 'play' && !compact ? -Math.min(Math.max(0, overlap), Math.max(0, left - 16)) : 0
  const model: LlmChoice | undefined = adv ? storyModel(adv) : undefined
  const large = adv?.settings.largeText

  return (
    <ThemeCtx.Provider value={theme}>
      <InfoPanelSwitch.Provider value={setInfoPanel}>
      <div className="absolute inset-0 overflow-hidden" style={{ ...vars, color: 'var(--st-text)', background: 'var(--st-bg)' }}>
        <StoryStyles />
        {/* Backdrop */}
        <AnimatePresence>
          <motion.div key={theme.id} className="absolute inset-0" style={{ background: theme.backdrop }} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.8, ease }} />
        </AnimatePresence>
        {theme.id === 'dynamic' && cover?.kind === 'image' && (
          <motion.img
            src={fileUrl(cover.path)}
            initial={{ opacity: 0 }}
            animate={{ opacity: 0.16 }}
            transition={{ duration: 1.2 }}
            className="st-drift pointer-events-none absolute inset-0 size-full scale-110 object-cover blur-[60px] saturate-150"
          />
        )}
        <div className="grain pointer-events-none absolute inset-0" />

        <AnimatePresence>{phase === 'loading' && <LoadingScreen title={adv?.title} />}</AnimatePresence>

        {phase === 'missing' && (
          <EmptyState title="Adventure not found" body="It may have been deleted." action={<Button onClick={() => navigate('/stories')}>Back to stories</Button>} className="h-full" />
        )}

        {adv && (phase === 'setup' || phase === 'play') && (
          <>
            <TopBar
              adv={adv}
              model={model}
              panelOpen={panel}
              onTogglePanel={() => setPanel((p) => !p)}
              onModel={(llm) => change((cur) => ({ settings: settingsForModel(cur.settings, llm) }))}
              onPlayer={(p) => change((cur) => ({ player: { ...cur.player, ...p } }))}
              onUndo={() => void ctl.undo()}
              onRedo={() => void ctl.redo()}
              onStudio={() => void sendToStudio()}
              busy={ctl.busy}
              onCards={(fn) => change((cur) => ({ cards: fn(cur.cards) }))}
              onAddCast={addCast}
            />

            <div
              ref={scroller}
              onScroll={onScroll}
              className="absolute inset-0 overflow-y-auto"
              style={{ maskImage: compact ? (phase === 'setup' ? PHONE_MASK_SETUP : PHONE_MASK) : 'linear-gradient(to bottom, transparent 0, black 84px, black calc(100% - 170px), transparent calc(100% - 48px))' }}
            >
              <motion.div animate={{ x: shift }} transition={{ type: 'spring', stiffness: 320, damping: 36 }} className="mx-auto min-h-full px-6 max-md:px-5" style={{ maxWidth: 820 + 48 }}>
                {phase === 'setup' && scenario ? (
                  <StartFlow root={scenario} defaultName={adv.player.name} onDone={(r, v, n, cast) => void setupDone(r, v, n, cast)} />
                ) : (
                  <motion.div
                    initial={{ opacity: 0, y: 14 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.7, ease, delay: 0.05 }}
                    className="pt-[104px] pb-[210px] max-md:pt-[calc(var(--sat,0px)+92px)] max-md:pb-[calc(var(--sab,0px)+150px)]"
                    style={{ fontFamily: storyFont(adv.settings.textStyle), fontSize: compact ? (large ? 19 : 16.5) : large ? 20 : 17, lineHeight: compact ? 1.78 : 1.9 }}
                  >
                    <header className="mb-8 flex flex-col items-center text-center max-md:mb-6">
                      <LogoMark size={compact ? 28 : 32} />
                      <h1 className="mt-3 font-serif text-[30px] leading-tight font-semibold tracking-tight max-md:text-[25px] max-md:text-balance" style={{ color: 'var(--st-text)' }}>
                        {adv.title || 'Untitled adventure'}
                      </h1>
                      <div className="mt-4 h-px w-24 bg-[linear-gradient(90deg,transparent,var(--accent),transparent)] opacity-70" />
                    </header>
                    <StoryView adv={adv} ctl={ctl} animateText={adv.settings.textAnimation} onOpen={setLightbox} />
                    {!adv.actions.length && !ctl.busy && (
                      <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="flex flex-col items-center gap-3 py-10 text-center font-sans">
                        <p className="text-[14px] text-fg-2">The page is blank. Take a turn, or let the AI set the scene.</p>
                        <Button variant="primary" icon={<FastForward className="size-4" />} onClick={() => void ctl.generateOpening()}>
                          Begin the story
                        </Button>
                      </motion.div>
                    )}
                  </motion.div>
                )}
              </motion.div>
            </div>

            {phase === 'play' && (
              <motion.div
                animate={{ x: shift }}
                transition={{ type: 'spring', stiffness: 320, damping: 36 }}
                className="pointer-events-none absolute inset-x-0 bottom-6 z-30 mx-auto px-6 font-sans max-md:bottom-[calc(max(0px,var(--sab,0px)_-_var(--kb,0px))_+_10px)] max-md:px-3 max-md:has-[textarea:focus]:bottom-2.5"
                style={{ maxWidth: 820 + 48, fontSize: large ? 15 : undefined }}
              >
                <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.6, ease, delay: 0.25 }}>
                  {/* Slides away while reading back (see useBarAutoHide); inert so it can't be tabbed into while gone. */}
                  <motion.div
                    data-bar={bar.hidden ? 'hidden' : 'shown'}
                    inert={bar.hidden}
                    initial={false}
                    animate={bar.hidden ? { y: '140%', opacity: 0 } : { y: 0, opacity: 1 }}
                    transition={bar.hidden ? { ...springSoft, opacity: { duration: 0.22, ease } } : { ...spring, opacity: { duration: 0.2, ease } }}
                    onFocusCapture={(e) => e.target instanceof HTMLTextAreaElement && setTyping(true)}
                    onBlurCapture={(e) => e.target instanceof HTMLTextAreaElement && setTyping(false)}
                  >
                    <CommandBar
                      ctl={ctl}
                      settings={adv.settings}
                      open={input}
                      setOpen={setInput}
                      onDraft={setDraft}
                      model={model}
                      onSettings={(p) => change((cur) => ({ settings: { ...cur.settings, ...p } }))}
                      commands={commands}
                      storyCommandIds={storyCommandIds}
                      replies={repliesFor(adv as Adventure)}
                      onManageCommands={() => {
                        setPanel(true)
                        setGameTick((t) => t + 1)
                      }}
                    />
                  </motion.div>
                </motion.div>
              </motion.div>
            )}

            <SidePanel
              open={panel && phase === 'play'}
              onClose={() => setPanel(false)}
              adv={adv as Adventure}
              change={change}
              flush={flush}
              scenario={scenario}
              model={model}
              onModel={(llm) => change((cur) => ({ settings: settingsForModel(cur.settings, llm) }))}
              onInspect={() => setInspect(true)}
              onStudio={() => void sendToStudio()}
              studioBusy={studioBusy}
              dynamicVars={dynamicVars}
              cast={{ onAdd: addCast, busy: ctl.busy }}
              openGame={gameTick}
            />
            <InspectDialog open={inspect} onClose={() => setInspect(false)} adv={adv} />
          </>
        )}
        <AssetLightbox assetId={lightbox} onClose={() => setLightbox(null)} />
      </div>
      </InfoPanelSwitch.Provider>
    </ThemeCtx.Provider>
  )
}
