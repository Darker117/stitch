// The music studio's DAW (route /studio/music/project/:id), laid out like Suno Studio: top bar, the
// arrangement, the bottom panel (effects rack / clip editor), the bottom bar, the Library on the right and
// the Studio Agent floating over the timeline or docked on the left.
import { useEffect, useRef } from 'react'
import { useNavigate, useParams } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines } from 'lucide-react'
import { ease } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { Page } from '@/components/shell/page'
import { Button } from '@/components/ui/button'
import { EmptyState, Spinner } from '@/components/ui/misc'
import { useDaw } from './store'
import { setUi, timelineCtl, useDawUi } from './ui'
import { isTyping, projectEnd } from './model'
import { copySelection, deleteSelection, duplicateSelection, paste, selectAllClips, splitAtPlayhead, toggleLoop } from './actions'
import { TopBar } from './TopBar'
import { EmptyHint, Timeline } from './Timeline'
import { BottomBar } from './BottomBar'
import { LibraryPanel } from './LibraryPanel'
import { DawDialogs } from './dialogs'
import { EffectsRack, PluginBrowser } from './fx/Rack'
import { ClipEditor } from './clip-editor/ClipEditor'
import { StudioAgent } from './agent/StudioAgent'
import { LearnProvider } from './learn'
import { addTake, dawEngine, engine } from './engine'
import { encodeWav, exportToLibrary, renderProject } from './export'
import * as dawActions from './actions'
import { saveVersion, restoreVersion } from './store'
import { newDawProject, openSongInStudio, rememberDaw } from './open'
import { MusicHeader } from '../MusicHeader'

// Dev: drive the studio from STITCH_DEBUG_JS / the console (also in `--mode development` test builds, like `__chat`).
if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__daw = { useDaw, useDawUi, setUi, engine, dawEngine, addTake, renderProject, encodeWav, exportToLibrary, actions: dawActions, open: { newDawProject, openSongInStudio }, saveVersion, restoreVersion, timelineCtl }

function useDawKeys(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (isTyping(e.target) || e.defaultPrevented) return
      const s = useDaw.getState()
      if (!s.project) return
      const mod = e.ctrlKey || e.metaKey
      if (mod && e.shiftKey && (e.code === 'Comma' || e.key === ',' || e.key === '<')) {
        e.preventDefault()
        setUi({ dialog: 'settings' })
        return
      }
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return
      const k = e.key.toLowerCase()
      if (mod) {
        let handled = true
        if (k === 'z') {
          if (e.shiftKey) s.redo()
          else s.undo()
        } else if (k === 'y') s.redo()
        else if (k === 'd') duplicateSelection()
        else if (k === 'c') copySelection()
        else if (k === 'x') copySelection(true)
        else if (k === 'v') paste()
        else if (k === 'a') selectAllClips()
        else if (k === '=' || k === '+') timelineCtl.zoomBy(1.5)
        else if (k === '-') timelineCtl.zoomBy(1 / 1.5)
        else if (k === '0') timelineCtl.fit()
        else handled = false
        if (handled) e.preventDefault()
        return
      }
      let handled = true
      switch (k) {
        case ' ':
          ;(document.activeElement as HTMLElement | null)?.blur?.()
          if (s.transport.playing) s.pause()
          else s.play()
          break
        case 'enter':
          s.stop()
          break
        case 'r':
          s.toggleRecord()
          break
        case 'l':
          toggleLoop()
          break
        case 'm':
          s.setTransport({ metronome: !s.transport.metronome })
          break
        case 's':
          splitAtPlayhead()
          break
        case 'a':
          if (e.shiftKey) s.setPanel(s.panel === 'automation' ? null : 'automation')
          else handled = false
          break
        case 'delete':
        case 'backspace':
          deleteSelection()
          break
        case 'home':
          s.seek(0)
          timelineCtl.reveal(0)
          break
        case 'end':
          s.seek(projectEnd(s.project))
          timelineCtl.reveal(projectEnd(s.project))
          break
        case 'escape':
          s.select({ clipIds: [], range: undefined })
          break
        case '=':
        case '+':
          timelineCtl.zoomBy(1.5)
          break
        case '-':
          timelineCtl.zoomBy(1 / 1.5)
          break
        default:
          handled = false
      }
      if (handled) e.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

function BottomPanel(): React.JSX.Element {
  const panel = useDaw((s) => s.panel)
  const target = useDaw((s) => s.selection.trackId)
  const h = useDawUi((s) => s.bottomH)
  const drag = useRef<{ y: number; h: number } | null>(null)
  return (
    <motion.div
      key="bottom"
      initial={{ opacity: 0, y: 18 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 18 }}
      transition={{ duration: 0.24, ease }}
      className="relative mx-3 mt-2 shrink-0 overflow-hidden rounded-2xl border border-line bg-black/20 max-md:mx-2"
      style={{ height: h }}
    >
      <div
        className="absolute inset-x-0 top-0 z-10 h-1.5 cursor-row-resize hover:bg-[color-mix(in_oklab,var(--accent)_40%,transparent)]"
        onPointerDown={(e) => {
          ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
          drag.current = { y: e.clientY, h }
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (d) setUi({ bottomH: Math.round(Math.max(140, Math.min(window.innerHeight * 0.6, d.h - (e.clientY - d.y)))) })
        }}
        onPointerUp={() => (drag.current = null)}
        onDoubleClick={() => setUi({ bottomH: 240 })}
      />
      <div className="h-full overflow-auto">{panel === 'plugins' ? <EffectsRack target={target ?? 'master'} /> : <ClipEditor />}</div>
    </motion.div>
  )
}

export function DawPage(): React.JSX.Element {
  const { id } = useParams()
  const navigate = useNavigate()
  const project = useDaw((s) => s.project)
  const missing = useDaw((s) => s.missing)
  const panel = useDaw((s) => s.panel)
  const target = useDaw((s) => s.selection.trackId)
  const library = useDawUi((s) => s.library)
  const agentOpen = useDawUi((s) => s.agentOpen)
  const docked = useDawUi((s) => s.agentDocked)
  const browser = useDawUi((s) => s.pluginBrowser)
  const compact = useCompact()
  useDawKeys()

  useEffect(() => {
    if (!id) return
    rememberDaw(id)
    void useDaw.getState().load(id)
  }, [id])
  useEffect(
    () => () => {
      void useDaw.getState().unload()
    },
    []
  )

  if (missing && project?.id !== id)
    return (
      <Page>
        <EmptyState icon={<AudioLines />} title="This project isn’t here any more" body="It may have been deleted. Your other projects are in the music studio." action={<Button onClick={() => navigate('/studio/music')}>Back to the music studio</Button>} />
      </Page>
    )
  if (!project || project.id !== id)
    return (
      <Page>
        <div className="grid h-full place-items-center">
          <Spinner className="size-12" label="Loading" />
        </div>
      </Page>
    )

  const agent = (dock: boolean): React.JSX.Element => <StudioAgent docked={dock} onDock={(d) => setUi({ agentDocked: d })} onClose={() => setUi({ agentOpen: false })} />

  return (
    <LearnProvider>
      <Page scroll={false} className="flex flex-col">
        {/* The music studio's header: the DAW is one of its tabs (phones keep the room for the arrangement). */}
        {!compact && <MusicHeader view="daw" />}
        <div className="flex min-h-0 flex-1">
          <AnimatePresence initial={false}>
            {agentOpen && docked && !compact && (
              <motion.aside key="agent" initial={{ opacity: 0, x: -24 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -24 }} transition={{ duration: 0.28, ease }} className="flex w-[340px] shrink-0 flex-col border-r border-line" data-learn="agent">
                {agent(true)}
              </motion.aside>
            )}
          </AnimatePresence>
          <div className="flex min-w-0 flex-1 flex-col">
            <TopBar />
            <div className="flex min-h-0 flex-1">
              <div className="relative flex min-w-0 flex-1 flex-col">
                <div className="relative mx-3 flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-line bg-black/[0.18] max-md:mx-2">
                  <Timeline />
                  <EmptyHint />
                  <AnimatePresence>
                    {agentOpen && (!docked || compact) && (
                      <motion.div key="float" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 16 }} transition={{ duration: 0.26, ease }} className="pointer-events-none absolute inset-x-0 bottom-[34px] z-[60] flex justify-center px-4 max-md:bottom-[30px] max-md:px-2">
                        <div className="pointer-events-auto w-full max-w-[640px]" data-learn="agent">
                          {agent(false)}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
                <AnimatePresence>{(panel === 'plugins' || panel === 'editor') && <BottomPanel />}</AnimatePresence>
              </div>
              <AnimatePresence initial={false}>
                {library && (
                  <motion.aside
                    key="library"
                    initial={{ opacity: 0, x: 24 }}
                    animate={{ opacity: 1, x: 0 }}
                    exit={{ opacity: 0, x: 24 }}
                    transition={{ duration: 0.28, ease }}
                    className="shrink-0 max-md:absolute max-md:inset-0 max-md:z-[70] max-md:bg-[var(--panel-strong)] max-md:backdrop-blur-xl"
                  >
                    <LibraryPanel />
                  </motion.aside>
                )}
              </AnimatePresence>
            </div>
            <BottomBar compact={compact} />
          </div>
        </div>
        <PluginBrowser open={browser} onClose={() => setUi({ pluginBrowser: false })} target={target ?? 'master'} />
        <DawDialogs />
      </Page>
    </LearnProvider>
  )
}
