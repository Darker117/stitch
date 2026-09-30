// Settings → Agents: the agent engines on this PC. DeepSeek Harness (bundled) — on or off, whether it starts with
// Stitch, start / stop it now — and Hermes Agent when it's installed. Switched off, agents that use an engine run on
// Stitch's own loop instead. The processes themselves are `services/agents`.
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { ArrowUpRight, Play, Square } from 'lucide-react'
import type { HarnessId, HarnessStatus } from '@shared/agents'
import { errorText, invoke } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { SwitchRow } from '@/components/ui/controls'
import { SectionTitle, StatusDot, Surface } from '@/components/ui/misc'
import { loadAgentsStatus, startHarness, useAgents, useAgentsStatus } from '@/stores/agents'
import { useAppSettings, useSettings } from '@/stores/settings'
import { toast } from '@/stores/toast'

function stateOf(h: HarnessStatus | undefined, starting: boolean): { dot: 'online' | 'offline' | 'busy' | 'warn'; text: string } {
  if (!h) return { dot: 'offline', text: 'Checking…' }
  if (h.disabled) return { dot: 'offline', text: 'Switched off' }
  if (!h.available) return { dot: 'offline', text: h.id === 'dsh' ? 'Not in this build' : 'Not installed' }
  if (starting) return { dot: 'busy', text: 'Starting…' }
  if (h.running) return { dot: 'online', text: 'Running' }
  if (h.error) return { dot: 'warn', text: 'Stopped with an error' }
  return { dot: 'offline', text: 'Stopped' }
}

function HarnessCard({ id, children }: { id: HarnessId; children?: React.ReactNode }): React.JSX.Element {
  const h = useAgents((s) => s.status?.harnesses.find((x) => x.id === id))
  const starting = useAgents((s) => !!s.starting[id])
  const startError = useAgents((s) => s.startError[id])
  const [stopping, setStopping] = useState(false)
  const state = stateOf(h, starting)
  const stop = async (): Promise<void> => {
    setStopping(true)
    try {
      await invoke('agents:stop', id)
      await loadAgentsStatus(true)
    } catch (err) {
      toast.error('Couldn’t stop it', errorText(err))
    } finally {
      setStopping(false)
    }
  }
  const error = startError ?? (h?.running ? undefined : h?.error)
  return (
    <Surface className="space-y-4 p-5 max-md:p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[14px] font-semibold text-fg">{h?.name ?? (id === 'dsh' ? 'DeepSeek Harness' : 'Hermes Agent')}</div>
          <div className="mt-1 flex items-center gap-2 text-[12px] text-fg-3">
            <StatusDot state={state.dot} />
            <span>{state.text}</span>
            {h?.version && <span className="font-mono text-[11px]">· {h.version}</span>}
            {h?.bundled && <span>· comes with Stitch</span>}
          </div>
        </div>
        {h?.available &&
          (h.running ? (
            <Button size="sm" variant="secondary" icon={<Square className="size-3.5" />} loading={stopping} onClick={() => void stop()}>
              Stop
            </Button>
          ) : (
            <Button size="sm" variant="secondary" icon={<Play className="size-3.5" />} loading={starting} onClick={() => void startHarness(id)}>
              Start
            </Button>
          ))}
      </div>
      {children}
      {h?.imported && !h.disabled && (
        <p className="text-[12px] leading-relaxed text-fg-3">
          Uses your own settings from <span className="font-mono text-[11.5px] text-fg-2">{h.imported}</span>
          {id === 'dsh' ? ' — its providers, keys, default model and skills — plus Stitch’s text models.' : '.'}
        </p>
      )}
      {error && <p className="text-[12px] leading-relaxed whitespace-pre-line text-danger">{error}</p>}
    </Surface>
  )
}

export function AgentsSettings(): React.JSX.Element {
  const navigate = useNavigate()
  const settings = useAppSettings()
  const update = useSettings((s) => s.update)
  useAgentsStatus()
  const hermes = useAgents((s) => s.status?.harnesses.find((x) => x.id === 'hermes'))
  const dsh = settings.agents?.dsh ?? {}
  const dshOn = dsh.enabled !== false
  const set = (patch: NonNullable<typeof settings.agents>): void => void update({ agents: patch })

  return (
    <div className="space-y-6">
      <SectionTitle>Agents</SectionTitle>
      <p className="-mt-3 max-w-[600px] text-[12.5px] leading-relaxed text-fg-3">
        The engines behind Stitch’s agents: they run the app for you, code in your workspaces and take on long tasks. Switched off, agents run on Stitch’s own engine with the chat’s model instead.
      </p>

      <HarnessCard id="dsh">
        <div className="space-y-4">
          <SwitchRow label="Use DeepSeek Harness" help="Off: it never runs, and every agent uses Stitch’s own engine." checked={dshOn} onChange={(v) => set({ dsh: { enabled: v } })} />
          <SwitchRow
            label="Start with Stitch"
            help="Starts it in the background when Stitch opens, so the first reply doesn’t wait for it. Off: it starts the first time an agent needs it."
            checked={dshOn && dsh.autoStart !== false}
            disabled={!dshOn}
            onChange={(v) => set({ dsh: { autoStart: v } })}
          />
        </div>
      </HarnessCard>

      {hermes?.available || hermes?.disabled ? (
        <HarnessCard id="hermes">
          <SwitchRow
            label="Use Hermes Agent"
            help="For agents you set to run on Hermes. It starts only when one of them needs it."
            checked={settings.agents?.hermes?.enabled !== false}
            onChange={(v) => set({ hermes: { enabled: v } })}
          />
        </HarnessCard>
      ) : (
        <p className="text-[12px] text-fg-3">Hermes Agent isn’t installed on this PC — install it to run agents on it too (optional).</p>
      )}

      <Button variant="ghost" className="-ml-3" iconRight={<ArrowUpRight className="size-3.5" />} onClick={() => navigate('/agents')}>
        Manage agents and workspaces
      </Button>
    </div>
  )
}
