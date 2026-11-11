// Agents (`@shared/agents`): app tools relayed to the desktop window, the loopback server harnesses reach them and
// Stitch's text models through (`mcp.ts`, `model-bridge.ts`), the harness processes (`harness.ts`), harness turns
// written into chats (`runs.ts`), workspaces (`workspaces.ts`) and the built-in agents (`seed.ts`).
import type { AgentsStatus, HarnessStatus } from '@shared/agents'
import { emit, handle, onEmit } from '../../ipc'
import { getSettings } from '../../settings'
import { installEngine } from './engines'
import { scratchDir } from './harness'
import { applyExternal, externalStatus, externalToken, mcpInfo, stopMcp } from './mcp'
import { registerRelay } from './relay'
import { allHarnesses, answerPermission, cancelTurn, harness, markShutdown, resetChat, resumeInterrupted, sendTurn, stopAllTurns, waitTurn } from './runs'
import { subagentTranscript } from './dsh-logs'
import { seedAgents } from './seed'
import { registerWorkspaces } from './workspaces'

function status(): AgentsStatus {
  const harnesses: HarnessStatus[] = []
  for (const h of allHarnesses()) harnesses.push(h.status())
  return { harnesses, mcp: mcpInfo(), external: externalStatus() }
}

function changed(): void {
  emit('agents:status', status())
}

export function registerAgents(): void {
  seedAgents()
  registerRelay()
  registerWorkspaces()
  for (const h of allHarnesses()) {
    const exit = h.onExit
    h.onExit = (reason) => {
      exit(reason)
      changed()
    }
  }
  handle('agents:status', () => status())
  handle('agents:start', async (id) => {
    const h = harness(id)
    await h.ensure().catch(() => null)
    // The models it offers come with a session: learn them once from a throwaway one.
    if (h.running && !h.modelOption) {
      try {
        const s = await h.newSession(scratchDir(), [])
        await h.closeSession(s.sessionId)
      } catch (err) {
        console.warn('[agents] model probe', err)
      }
    }
    changed()
    return h.status()
  })
  // Codex / Gemini CLI: install what's missing (the user's click), and their own sign-in (the user signs in, in the
  // browser it opens on this PC).
  handle('agents:install', async (id) => {
    if (id !== 'codex' && id !== 'gemini') return harness(id).status()
    let last = 0
    await installEngine(id, () => {
      if (Date.now() - last < 200) return
      last = Date.now()
      changed()
    })
    changed()
    return harness(id).status()
  })
  handle('agents:signIn', async (id, methodId) => {
    const h = harness(id)
    const done = h.authenticate(methodId).catch((err: unknown) => console.warn('[agents] sign-in', err instanceof Error ? err.message : err))
    changed()
    await done
    changed()
    return h.status()
  })
  handle('agents:stop', (id) => {
    const h = harness(id)
    stopAllTurns(h)
    h.stop()
    changed()
    return h.status()
  })
  // Other apps on this PC (Settings → Agents): their own listener and token.
  handle('agents:externalToken', (renew) => externalToken(renew === true))
  void applyExternal().then(changed)
  handle('agents:send', async (req) => {
    const r = await sendTurn(req)
    changed()
    return r
  })
  handle('agents:cancel', (chatId, heard) => cancelTurn(chatId, heard))
  handle('agents:wait', (chatId, timeoutMs) => waitTurn(chatId, timeoutMs))
  handle('agents:permission', (requestId, optionId) => answerPermission(requestId, optionId))
  handle('agents:reset', (chatId) => resetChat(chatId))
  handle('agents:subagentLog', (chatId, match) => subagentTranscript(chatId, match))

  // Switched off in Settings → Agents: stop it now (its chats carry on with Stitch's own engine).
  onEmit((event) => {
    if (event !== 'settings:changed') return
    for (const h of allHarnesses()) {
      if (!h.enabled && h.running) {
        stopAllTurns(h)
        h.stop()
      }
    }
    changed()
    const e = externalStatus()
    if (e.on !== e.running || (e.on && e.error)) void applyExternal().then(changed)
  })

  // DeepSeek Harness starts with Stitch (unless switched off) so the first reply doesn't wait for it — but well after
  // launch (it's a second Node process loading thousands of modules), or sooner when a chat needs it (`agents:start`
  // / the first message start it on demand).
  setTimeout(() => {
    const dsh = harness('dsh')
    if (!dsh.enabled || getSettings().agents?.dsh?.autoStart === false || !dsh.find()) return
    void dsh
      .ensure()
      .then(changed, (err: unknown) => {
        console.warn('[agents] DeepSeek Harness didn’t start:', err instanceof Error ? err.message : err)
        changed()
      })
  }, 45_000)

  // Long tasks Stitch closing (or a crash) cut off carry on once the window is up and the harness can start.
  setTimeout(() => {
    void resumeInterrupted(getSettings().agents?.resume !== false)
      .then((n) => {
        if (n) changed()
      })
      .catch((err: unknown) => console.warn('[agents] resume', err))
  }, 9000)
}

export function shutdownAgents(): void {
  markShutdown()
  stopAllTurns()
  for (const h of allHarnesses()) h.stop()
  stopMcp()
}
