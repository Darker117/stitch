// Tells main when the window is busy — a voice call, an agent turn (Stitch's or a harness's), subagents, renders in
// the queue, a production finishing itself — so a minimised or tray-hidden window throttles only when nothing in it
// needs to keep running (`lib/idle.ts setBusy`, main `applyThrottle`). Mounted in the desktop shell.
import { useEffect } from 'react'
import { useAgents } from '@/stores/agents'
import { useDbSelect } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { useSubagents } from '@/lib/agent/subagents'
import { useVoiceChat } from '@/lib/voice-chat/conversation'
import { setBusy } from '@/lib/idle'
import { useRuntime } from '@/features/create/runtime'

export function BusyReport(): null {
  const call = useVoiceChat((s) => s.phase !== 'off')
  const turns = useAgents((s) => Object.values(s.runs).some((r) => r.running))
  const subagents = useSubagents((s) => Object.values(s.batches).some((b) => !b.endedAt))
  const renders = useGen((s) => Object.values(s.jobs).some((j) => j.status === 'queued' || j.status === 'running'))
  const chats = useRuntime((s) => Object.values(s.running).some(Boolean))
  // Only what's already loaded (no collection is read for this).
  const pilot = useDbSelect((d) => Object.values(d.productions ?? {}).some((p) => !!p.autopilot && !['done', 'stopped', 'error'].includes(p.autopilot.stage)))
  const busy = call || turns || subagents || renders || chats || pilot
  useEffect(() => setBusy('shell', busy), [busy])
  return null
}
