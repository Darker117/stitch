// Bottom bar: the four panel toggles (Plugins · Automation | Clip editor · Take lanes), "+ Add Track
// Effects", the Studio Agent button (when it's closed), import, zoom − fit + and Learn.
import { motion } from 'motion/react'
import { AudioWaveform, FolderOpen, Minus, MoveHorizontal, Plus, Rows3, SlidersVertical, Sparkles, Spline } from 'lucide-react'
import { cn } from '@/lib/utils'
import { spring, springSnappy } from '@/lib/motion'
import type { DawPanel } from './contract'
import { useDaw } from './store'
import { setUi, timelineCtl, useDawUi } from './ui'
import { Pill, Tip } from './controls'
import { pickAndImport } from './actions'
import { LearnButton } from './learn'

function PanelToggle({ value, label, help, keys, learn, children }: { value: Exclude<DawPanel, null>; label: string; help: string; keys?: string; learn: string; children: React.ReactNode }): React.JSX.Element {
  const panel = useDaw((s) => s.panel)
  const active = panel === value
  return (
    <Tip label={`${label} — ${help}`} keys={keys} side="top">
      <button
        data-learn={learn}
        aria-label={label}
        aria-pressed={active}
        onClick={() => useDaw.getState().setPanel(active ? null : value)}
        className={cn('relative grid size-7 place-items-center rounded-full transition-colors duration-150 [&>svg]:size-[15px]', active ? 'text-fg' : 'text-fg-3 hover:text-fg')}
      >
        {active && <motion.span layoutId="daw-panel-toggle" className="absolute inset-0 rounded-full bg-white/[0.14]" transition={spring} />}
        <span className="relative">{children}</span>
      </button>
    </Tip>
  )
}

export function BottomBar({ compact }: { compact: boolean }): React.JSX.Element {
  const agentOpen = useDawUi((s) => s.agentOpen)
  const target = useDaw((s) => s.selection.trackId)
  const targetName = useDaw((s) => (s.selection.trackId === 'master' ? 'Main' : s.project?.tracks.find((t) => t.id === s.selection.trackId)?.name))
  return (
    <div className="flex h-12 shrink-0 items-center gap-2 border-t border-line px-3 max-md:gap-1.5 max-md:px-2">
      <Pill>
        <PanelToggle value="plugins" label="Plugins" help="the selected track's effects rack" learn="plugins">
          <SlidersVertical />
        </PanelToggle>
        <PanelToggle value="automation" label="Automation" help="draw parameter changes over time" keys="Shift A" learn="automation">
          <Spline />
        </PanelToggle>
      </Pill>
      <Pill>
        <PanelToggle value="editor" label="Clip editor" help="notes for MIDI, warp and fades for audio" learn="clip-editor">
          <AudioWaveform />
        </PanelToggle>
        <PanelToggle value="takes" label="Take lanes" help="every take of the selected track; pick the one that plays" learn="takes">
          <Rows3 />
        </PanelToggle>
      </Pill>

      <div className="flex min-w-0 flex-1 justify-center">
        <Tip label={`Add an effect to ${targetName ?? 'the Main bus'}`}>
          <motion.button
            data-learn="add-track-effects"
            whileTap={{ scale: 0.96 }}
            transition={springSnappy}
            onClick={() => {
              if (!target) useDaw.getState().select({ trackId: 'master' })
              setUi({ pluginBrowser: true })
            }}
            className="flex h-9 items-center gap-1.5 rounded-full border border-[color-mix(in_oklab,var(--accent)_35%,transparent)] bg-[color-mix(in_oklab,var(--accent)_14%,transparent)] px-4 text-[12.5px] font-medium text-fg transition-colors hover:bg-[color-mix(in_oklab,var(--accent)_22%,transparent)] max-md:px-3"
          >
            <Plus className="size-3.5" />
            {compact ? 'Effects' : 'Add Track Effects'}
          </motion.button>
        </Tip>
      </div>

      {!agentOpen && (
        <Tip label="Studio Agent — ask it to generate or change something">
          <motion.button
            data-learn="agent"
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            onClick={() => setUi({ agentOpen: true })}
            className="flex h-9 items-center gap-1.5 rounded-full border border-line bg-white/[0.035] px-3 text-[12.5px] font-medium transition-colors hairline hover:bg-white/[0.07]"
          >
            <Sparkles className="size-3.5 text-accent" />
            <span className="max-md:hidden">Agent</span>
          </motion.button>
        </Tip>
      )}
      {!compact && (
        <Tip label="Add audio or MIDI files">
          <button onClick={() => void pickAndImport()} className="grid size-9 place-items-center rounded-full border border-line bg-white/[0.035] text-fg-2 transition-colors hairline hover:bg-white/[0.07] hover:text-fg" aria-label="Add files">
            <FolderOpen className="size-3.5" />
          </button>
        </Tip>
      )}
      <Pill className={cn(compact && 'hidden')}>
        <Tip label="Zoom out" keys="−">
          <button data-learn="zoom-out" aria-label="Zoom out" onClick={() => timelineCtl.zoomBy(1 / 1.5)} className="grid size-7 place-items-center rounded-full text-fg-2 hover:bg-white/[0.07] hover:text-fg">
            <Minus className="size-3.5" />
          </button>
        </Tip>
        <Tip label="Fit the song">
          <button data-learn="zoom-fit" aria-label="Fit" onClick={() => timelineCtl.fit()} className="grid size-7 place-items-center rounded-full text-fg-2 hover:bg-white/[0.07] hover:text-fg">
            <MoveHorizontal className="size-3.5" />
          </button>
        </Tip>
        <Tip label="Zoom in" keys="+">
          <button data-learn="zoom-in" aria-label="Zoom in" onClick={() => timelineCtl.zoomBy(1.5)} className="grid size-7 place-items-center rounded-full text-fg-2 hover:bg-white/[0.07] hover:text-fg">
            <Plus className="size-3.5" />
          </button>
        </Tip>
      </Pill>
      <LearnButton />
    </div>
  )
}
