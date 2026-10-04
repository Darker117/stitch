// Settings → Agents: the agent engines on this PC. DeepSeek Harness (bundled) — on or off, whether it starts with
// Stitch, start / stop it now — and Hermes Agent when it's installed. Switched off, agents that use an engine run on
// Stitch's own loop instead. The processes themselves are `services/agents`.
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { ArrowUpRight, Play, Square } from 'lucide-react'
import type { HarnessId, HarnessStatus } from '@shared/agents'
import { HARNESS_NAME } from '@shared/agents'
import { AUTO_COMPACT } from '@shared/context'
import { errorText, invoke } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { SwitchRow } from '@/components/ui/controls'
import { Field, SectionTitle, StatusDot, Surface } from '@/components/ui/misc'
import { Select } from '@/components/ui/overlay'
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
          <div className="text-[14px] font-semibold text-fg">{h?.name ?? HARNESS_NAME[id]}</div>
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
  const codex = useAgents((s) => s.status?.harnesses.find((x) => x.id === 'codex'))
  const gemini = useAgents((s) => s.status?.harnesses.find((x) => x.id === 'gemini'))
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

      {/* Your own subscriptions: Codex (a ChatGPT plan) and Gemini CLI (a Google account), signed in there. */}
      {[
        { id: 'codex' as const, h: codex, label: 'Use Codex', help: 'For agents you set to run on Codex — your ChatGPT plan’s limits, through your own Codex and its sign-in. It starts only when one of them needs it.' },
        { id: 'gemini' as const, h: gemini, label: 'Use Gemini CLI', help: 'For agents you set to run on Gemini CLI — your Google account’s limits, through its own sign-in. It starts only when one of them needs it.' }
      ].map(({ id, h, label, help }) =>
        h?.available || h?.disabled ? (
          <HarnessCard key={id} id={id}>
            <SwitchRow label={label} help={help} checked={settings.agents?.[id]?.enabled !== false} onChange={(v) => set({ [id]: { enabled: v } })} />
          </HarnessCard>
        ) : (
          <p key={id} className="text-[12px] text-fg-3">
            {HARNESS_NAME[id]} isn’t set up on this PC{h?.needs?.what ? ` — ${h.needs.what}` : ''}{' '}
            <button type="button" className="text-fg-2 underline-offset-2 hover:text-fg hover:underline" onClick={() => navigate('/agents')}>
              Set it up on the Agents page
            </button>
          </p>
        )
      )}

      <SwitchRow
        label="Carry on interrupted tasks"
        help="When Stitch closes while an agent is working, the agent picks the task up again the next time Stitch starts. Off: the chat notes where it stopped and waits for you."
        checked={settings.agents?.resume !== false}
        onChange={(v) => set({ resume: v })}
      />

      <Field label="Subagents at once" help="When an agent splits a job into subagents. Auto: as many as memory allows — they share the loaded model through its parallel slots, and another model loads only when it fits next to the voice engine and ComfyUI.">
        <Select
          value={String(settings.agents?.subagents?.maxParallel ?? 0)}
          onChange={(v) => set({ subagents: { maxParallel: Number(v) } })}
          options={[{ value: '0', label: 'Auto (by memory)' }, ...[1, 2, 3, 4, 6, 8].map((n) => ({ value: String(n), label: n === 1 ? 'One at a time' : `Up to ${n}` }))]}
          className="max-w-[260px] max-md:max-w-none"
        />
      </Field>

      <Field label="Compact long chats" help="When a chat’s context fills up, its model folds the older turns into a summary before the next reply (the recent turns stay word for word). The ring next to the composer shows how full it is — its popover also sets each model’s context length and longest reply.">
        <Select
          value={String(settings.agents?.autoCompact ?? AUTO_COMPACT)}
          onChange={(v) => set({ autoCompact: Number(v) })}
          options={[
            { value: '1', label: 'When it’s full (default)' },
            ...[0.95, 0.9, 0.85, 0.8, 0.7].map((n) => ({ value: String(n), label: `At ${Math.round(n * 100)}% full` })),
            { value: '0', label: 'Never (only when I ask)' }
          ]}
          className="max-w-[260px] max-md:max-w-none"
        />
      </Field>

      <Button variant="ghost" className="-ml-3" iconRight={<ArrowUpRight className="size-3.5" />} onClick={() => navigate('/agents')}>
        Manage agents and workspaces
      </Button>
    </div>
  )
}
