// Play controller: turns, streaming, retry/alternates, undo/redo, edits and
// per-turn media (See / Animate / Narrate). Story scripts' Input hook runs
// before a player action is added, their Output hook before a reply is saved.
import { useCallback, useEffect, useRef, useState } from 'react'
import { nanoid } from 'nanoid'
import type { ActionType, Adventure, GenJob, ID, StoryAction } from '@shared/types'
import { commandInstruction, type StoryCommand } from '@shared/story-game'
import { errorText } from '@/lib/api'
import { db } from '@/stores/db'
import { chainResult } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { action as makeAction } from '../engine/adventure'
import { joinAction, syncAdventureCast } from '../engine/cast'
import type { ContextResult } from '../engine/context'
import { animateAction, autoClips, narrateAction, seeAction } from '../engine/media'
import { runTurn, stopUpkeep, upkeep, type TurnHandle } from '../engine/turn'
import { cleanOutput, isAiAction } from '../engine/text'
import { saveAside, trackLatest, trackPassage, withVersion } from '../engine/game'
import { keepThinking, passageThinking, storyThinking } from '../engine/thinking'
import { prepareScripts, runInputScripts, runOutputScripts, ScriptStopError } from '../engine/scripts/play'

export type TurnMode = 'do' | 'say' | 'story' | 'see'

export interface Streaming {
  targetId: string
  retry: boolean
  text: string
  /** Appended pieces, for the per-token fade. */
  chunks: string[]
  /** Hidden model thinking, if the model reasons. */
  reasoning: string
  startedAt: number
  /** How long it thought, once the passage's text started (the label stops counting there). */
  thinkMs?: number
}

export interface Thought {
  text: string
  ms: number
  /** Budget forcing closed the thinking at its budget. */
  forced?: boolean
}

/** A slash command being answered out of the story. */
export interface AsideStream {
  id: ID
  name: string
  input: string
  text: string
  reasoning: string
}

export interface MediaPending {
  see?: 'prompt'
  animate?: 'prompt' | 'keyframe' | 'video'
  keyframeJobId?: string
  narrate?: boolean
}

export interface PlayController {
  streaming: Streaming | null
  busy: boolean
  freshId: string | undefined
  lastCtx: ContextResult | null
  pending: Record<string, MediaPending>
  /** Thinking behind passages generated this session. */
  thoughts: Record<string, Thought>
  autoplay: string | null
  /** A slash command answered out of the story, while it's written. */
  aside: AsideStream | null
  submit: (mode: TurnMode, text: string) => Promise<void>
  /** Run a slash command: out of the story (an aside) or as the next turn. `retryId` = write that aside again. */
  command: (command: StoryCommand, input: string, retryId?: ID) => Promise<void>
  removeAside: (id: ID) => Promise<void>
  continueStory: () => Promise<void>
  retry: () => Promise<void>
  erase: () => Promise<void>
  undo: () => Promise<void>
  redo: () => Promise<void>
  stop: () => void
  edit: (id: string, text: string) => Promise<void>
  remove: (id: string) => Promise<void>
  cycle: (id: string, dir: -1 | 1) => Promise<void>
  see: (id: string, focus?: string) => Promise<GenJob[] | undefined>
  animate: (id: string) => Promise<void>
  narrate: (id: string) => Promise<void>
  generateOpening: () => Promise<void>
  /** Opt-in "X joins the story." line when characters are added mid-play (never while a turn is written). */
  announce: (names: string[]) => Promise<void>
}

function latest(id: string): Adventure | undefined {
  return db.get('adventures', id)
}

/** Resolve once `assetId` shows up in the turn's media (main attaches it as the job lands). */
async function untilAttached(advId: string, actionId: string, assetId: string, timeoutMs = 8000): Promise<boolean> {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    const a = latest(advId)?.actions.find((x) => x.id === actionId)
    if (!a) return false
    if (a.media?.some((m) => m.assetId === assetId)) return true
    await new Promise((r) => setTimeout(r, 150))
  }
  return false
}

export function usePlay(advId: string | undefined, flush: () => Promise<void>): PlayController {
  const [streaming, setStreaming] = useState<Streaming | null>(null)
  const [freshId, setFreshId] = useState<string | undefined>()
  const [lastCtx, setLastCtx] = useState<ContextResult | null>(null)
  const [pending, setPending] = useState<Record<string, MediaPending>>({})
  const [autoplay, setAutoplay] = useState<string | null>(null)
  const [thoughts, setThoughts] = useState<Record<string, Thought>>({})
  const [aside, setAside] = useState<AsideStream | null>(null)
  const handle = useRef<TurnHandle | null>(null)
  const stopped = useRef(false)
  const partial = useRef('')
  const mounted = useRef(true)
  const initFresh = useRef(false)
  const running = useRef(false)
  const [scripting, setScripting] = useState(false)

  // Warm the script sandbox when the adventure has scripts; the story game reads a latest passage it hasn't read yet
  // (the opening of a new story, a game just switched on).
  useEffect(() => {
    if (!advId) return
    prepareScripts(latest(advId))
    const adv = latest(advId)
    if (adv) trackLatest(adv)
  }, [advId])

  // Highlight the newest AI passage from the previous session too.
  useEffect(() => {
    if (!advId || initFresh.current) return
    const adv = latest(advId)
    if (!adv) return
    initFresh.current = true
    const last = adv.actions[adv.actions.length - 1]
    if (last && last.type === 'continue') setFreshId(last.id)
  })

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      // Leaving mid-reply is like Stop: what streamed so far is kept.
      if (handle.current) stopped.current = true
      handle.current?.abort()
    }
  }, [])

  // Leaving the story stops its summary / memory upkeep (it runs again after the next turn).
  useEffect(() => () => void (advId && stopUpkeep(advId)), [advId])

  const mark = useCallback((id: string, patch: MediaPending | null) => {
    setPending((p) => {
      const next = { ...p }
      if (patch === null) delete next[id]
      else next[id] = { ...(p[id] ?? {}), ...patch }
      return next
    })
  }, [])

  const see = useCallback(
    async (id: string, focus?: string): Promise<GenJob[] | undefined> => {
      await flush()
      const adv = advId ? latest(advId) : undefined
      const target = adv?.actions.find((a) => a.id === id)
      if (!adv || !target) return
      mark(id, { see: 'prompt' })
      try {
        return await seeAction(adv, target, focus)
      } catch (err) {
        toast.error('Could not render the scene', errorText(err))
        return undefined
      } finally {
        setPending((p) => {
          const n = { ...p }
          if (n[id]) n[id] = { ...n[id], see: undefined }
          return n
        })
      }
    },
    [advId, mark, flush]
  )

  const animate = useCallback(
    async (id: string) => {
      await flush()
      const adv = advId ? latest(advId) : undefined
      const target = adv?.actions.find((a) => a.id === id)
      if (!adv || !target) return
      mark(id, { animate: 'prompt' })
      try {
        const job = await animateAction(adv, target, (stage, j) => mark(id, { animate: stage, keyframeJobId: stage === 'keyframe' ? j.id : undefined }))
        if (job.status === 'error') toast.error('Animation failed', job.error)
      } catch (err) {
        toast.error('Could not animate the scene', errorText(err))
      } finally {
        setPending((p) => {
          const n = { ...p }
          if (n[id]) n[id] = { ...n[id], animate: undefined, keyframeJobId: undefined }
          return n
        })
      }
    },
    [advId, mark, flush]
  )

  const narrate = useCallback(
    async (id: string) => {
      await flush()
      const adv = advId ? latest(advId) : undefined
      const target = adv?.actions.find((a) => a.id === id)
      if (!adv || !target) return
      mark(id, { narrate: true })
      try {
        const asset = await narrateAction(adv, target)
        if (mounted.current) setAutoplay(asset.id)
      } catch (err) {
        toast.error('Narration unavailable', `${errorText(err)}. Set up a voice under Connectors → Voice.`)
      } finally {
        setPending((p) => {
          const n = { ...p }
          if (n[id]) n[id] = { ...n[id], narrate: undefined }
          return n
        })
      }
    },
    [advId, mark, flush]
  )

  /** Both images and video: render the still, then animate from it so the clip matches. */
  const seeThenAnimate = useCallback(
    async (id: string) => {
      if (!advId) return
      const jobs = await see(id)
      const job = jobs?.[0]
      if (!job) return
      mark(id, { animate: 'keyframe', keyframeJobId: job.id })
      // The still (after its repaint, when the characters are put in by the edit model — its draft when that failed). A
      // wait that can't go on (the job is gone) clears the keyframe mark rather than leaving it spinning.
      const done = await chainResult(job.id).catch(() => undefined)
      if (!done?.outputs.length) {
        mark(id, { animate: undefined, keyframeJobId: undefined })
        return
      }
      await untilAttached(advId, id, done.outputs[0])
      await animate(id)
    },
    [advId, see, animate, mark]
  )

  /** Stream a continuation of the current history. `retryId` regenerates that AI action. */
  const generate = useCallback(
    async (retryId?: string) => {
      if (!advId || running.current) return
      running.current = true
      try {
        await generateInner(advId, retryId)
      } finally {
        running.current = false
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [advId, flush, see, animate, seeThenAnimate, narrate]
  )

  async function generateInner(advId: string, retryId?: string): Promise<void> {
    {
      await flush()
      // Cast cards that follow their character pick up profile edits before the AI reads them.
      await syncAdventureCast(advId)
      const adv = latest(advId)
      if (!adv) return
      const idx = retryId ? adv.actions.findIndex((a) => a.id === retryId) : -1
      const history = idx >= 0 ? adv.actions.slice(0, idx) : adv.actions
      const targetId = retryId ?? nanoid(10)
      // The player's last action ran a slash command: its instruction goes with this turn (a retry runs it again).
      const lead = history[history.length - 1]
      const command = lead?.command ? commandInstruction(lead.command.prompt, lead.command.input ?? '', false) : undefined
      stopped.current = false
      partial.current = ''
      const startedAt = Date.now()
      setStreaming({ targetId, retry: !!retryId, text: '', chunks: [], reasoning: '', startedAt })
      const h = runTurn(
        adv,
        history,
        (display, thinkMs) => {
          partial.current = display
          if (!mounted.current) return
          setStreaming((s) => {
            if (!s || s.targetId !== targetId) return s
            const chunks = display.startsWith(s.text) ? (display.length > s.text.length ? [...s.chunks, display.slice(s.text.length)] : s.chunks) : [display]
            return { ...s, text: display, chunks, thinkMs }
          })
        },
        (reasoning) => {
          if (!mounted.current) return
          setStreaming((s) => (s && s.targetId === targetId ? { ...s, reasoning } : s))
        },
        { command }
      )
      handle.current = h
      let text: string | null = null
      let ctx: ContextResult | null = null
      let model: string | undefined
      let thought: Thought | undefined
      try {
        const res = await h.done
        text = res.text
        ctx = res.context
        model = res.llm.model
        if (res.reasoning) {
          // Only the thinking itself counts — not a wait behind a render, nor the prose.
          const t = { text: res.reasoning, ms: res.thinkingMs ?? 0, forced: res.forced }
          thought = t
          if (mounted.current) setThoughts((all) => ({ ...all, [targetId]: t }))
        }
      } catch (err) {
        if (stopped.current && partial.current.trim()) {
          text = cleanOutput(partial.current, { raw: adv.settings.rawOutput }) || partial.current.trim()
        } else if (err instanceof ScriptStopError) {
          toast.info('A script stopped this turn', err.message)
        } else if (!stopped.current && mounted.current) {
          toast.error('The story model failed', errorText(err))
        }
      } finally {
        handle.current = null
      }
      // (The play screen may be gone by now: the reply is still kept — the store works without it — only the screen's
      // own state isn't touched.)
      if (text === null && stopped.current && partial.current.trim()) text = partial.current.trim()
      // Output hook: scripts may rewrite (or swallow) the reply before it is kept.
      if (text) text = (await runOutputScripts(advId, history, text)).trim()
      if (text) {
        const final = text
        await db.update('adventures', advId, (cur) => {
          // Thinking is kept on the last few passages (or all, or none — the story's Keep thinking).
          const { keep } = storyThinking(cur.settings)
          const thinking = passageThinking(keep, thought)
          if (retryId) {
            return {
              ...cur,
              updatedAt: Date.now(),
              lastPlayedAt: Date.now(),
              actions: keepThinking(
                cur.actions.map((a) => {
                  if (a.id !== retryId) return a
                  const alts = a.alternates?.length ? a.alternates : [a.text]
                  // The new version's game state is read afresh (the old one stays with its own version).
                  return { ...a, text: final, alternates: [...alts.filter((x) => x !== final), final], model, media: a.media, state: undefined, ...thinking }
                }),
                keep
              )
            }
          }
          return {
            ...cur,
            updatedAt: Date.now(),
            lastPlayedAt: Date.now(),
            actions: keepThinking([...cur.actions, { id: targetId, type: 'continue', text: final, createdAt: Date.now(), alternates: [final], model, ...thinking }], keep)
          }
        })
        if (mounted.current) setFreshId(targetId)
        // The story game reads what the passage changed (the next turn waits for it).
        void trackPassage(advId, targetId)
        if (ctx) {
          if (mounted.current) setLastCtx(ctx)
          void upkeep(advId, ctx)
        }
        const fresh = latest(advId)
        if (fresh && !stopped.current) {
          const { autoSee, autoNarrate } = fresh.settings
          // No video model that can run (or none listed: the phone app offline): clips are skipped, stills still render.
          const autoAnimate = autoClips(fresh)
          if (autoSee && autoAnimate) void seeThenAnimate(targetId)
          else if (autoSee) void see(targetId)
          else if (autoAnimate) void animate(targetId)
          if (autoNarrate) void narrate(targetId)
        }
      }
      if (mounted.current) setStreaming(null)
    }
  }

  const append = useCallback(
    async (a: StoryAction) => {
      if (!advId) return
      await db.update('adventures', advId, (cur) => ({ ...cur, actions: [...cur.actions, a], redo: [], updatedAt: Date.now(), lastPlayedAt: Date.now() }))
    },
    [advId]
  )

  const submit = useCallback(
    async (mode: TurnMode, raw: string) => {
      if (!advId || running.current) return
      const text = raw.trim()
      if (mode === 'see') {
        const a = makeAction('see', text)
        await append(a)
        await see(a.id, text || undefined)
        return
      }
      if (!text) {
        await generate()
        return
      }
      let type = mode as ActionType
      let body = text
      // Input hook: scripts may rewrite the action, or stop the turn.
      running.current = true
      setScripting(true)
      try {
        await flush()
        const res = await runInputScripts(advId, type, body)
        if (res?.stop) {
          if (!res.messaged) toast.info('A script stopped this turn')
          return
        }
        if (res) {
          type = res.type
          body = res.text
        }
      } finally {
        running.current = false
        if (mounted.current) setScripting(false)
      }
      if (body.trim()) await append(makeAction(type, body))
      setFreshId(undefined)
      await generate()
    },
    [advId, append, generate, see, flush]
  )

  /** A slash command: out of the story = an aside written apart; else the player's turn asking for it, then the passage. */
  const command = useCallback(
    async (cmd: StoryCommand, input: string, retryId?: ID) => {
      if (!advId || running.current) return
      if (!cmd.aside) {
        await append(makeAction('story', input, { command: { id: cmd.id, name: cmd.name, prompt: cmd.prompt, ...(input ? { input } : {}) } }))
        setFreshId(undefined)
        await generate()
        return
      }
      running.current = true
      try {
        await flush()
        const adv = latest(advId)
        if (!adv) return
        const id = retryId ?? nanoid(10)
        stopped.current = false
        partial.current = ''
        setAside({ id, name: cmd.name, input, text: '', reasoning: '' })
        const h = runTurn(
          adv,
          adv.actions,
          (t) => {
            partial.current = t
            if (mounted.current) setAside((s) => (s && s.id === id ? { ...s, text: t } : s))
          },
          (r) => {
            if (mounted.current) setAside((s) => (s && s.id === id ? { ...s, reasoning: r } : s))
          },
          { command: commandInstruction(cmd.prompt, input, true), aside: true }
        )
        handle.current = h
        let text = ''
        let model: string | undefined
        try {
          const res = await h.done
          text = res.text
          model = res.llm.model
        } catch (err) {
          if (stopped.current && partial.current.trim()) text = cleanOutput(partial.current, { raw: adv.settings.rawOutput }) || partial.current.trim()
          else if (!stopped.current && mounted.current) toast.error(`/${cmd.name} failed`, errorText(err))
        } finally {
          handle.current = null
        }
        if (text.trim()) await saveAside(advId, { id, command: { id: cmd.id, name: cmd.name }, ...(input ? { input } : {}), text: text.trim(), at: Date.now(), model })
      } finally {
        running.current = false
        if (mounted.current) setAside(null)
      }
    },
    [advId, append, generate, flush]
  )

  const removeAside = useCallback(
    async (id: ID) => {
      if (!advId) return
      await db.update('adventures', advId, (cur) => ({ ...cur, asides: (cur.asides ?? []).filter((x) => x.id !== id) }))
    },
    [advId]
  )

  const continueStory = useCallback(async () => {
    setFreshId(undefined)
    await generate()
  }, [generate])

  const retry = useCallback(async () => {
    if (!advId) return
    const adv = latest(advId)
    const last = adv?.actions[adv.actions.length - 1]
    if (!last) return
    if (isAiAction(last) && last.type !== 'start') await generate(last.id)
    else await generate()
  }, [advId, generate])

  const stop = useCallback(() => {
    if (!handle.current) return
    stopped.current = true
    handle.current.abort()
  }, [])

  const erase = useCallback(async () => {
    if (!advId) return
    stop()
    await db.update('adventures', advId, (cur) => ({ ...cur, actions: cur.actions.slice(0, -1), updatedAt: Date.now() }))
  }, [advId, stop])

  const undo = useCallback(async () => {
    if (!advId || handle.current) return
    await db.update('adventures', advId, (cur) => {
      const last = cur.actions[cur.actions.length - 1]
      if (!last || (last.type === 'start' && cur.actions.length === 1)) return cur
      return { ...cur, actions: cur.actions.slice(0, -1), redo: [...cur.redo, last], updatedAt: Date.now() }
    })
  }, [advId])

  const redo = useCallback(async () => {
    if (!advId || handle.current) return
    await db.update('adventures', advId, (cur) => {
      const next = cur.redo[cur.redo.length - 1]
      if (!next) return cur
      return { ...cur, actions: [...cur.actions, next], redo: cur.redo.slice(0, -1), updatedAt: Date.now() }
    })
  }, [advId])

  const edit = useCallback(
    async (id: string, text: string) => {
      if (!advId) return
      const next = await db.update('adventures', advId, (cur) => ({ ...cur, actions: cur.actions.map((a) => (a.id === id ? { ...a, text } : a)), updatedAt: Date.now() }))
      // The latest passage edited: the story game reads it again (older ones keep what they had).
      const last = next ? [...next.actions].reverse().find((a) => isAiAction(a)) : undefined
      if (last?.id === id) void trackPassage(advId, id)
    },
    [advId]
  )

  const remove = useCallback(
    async (id: string) => {
      if (!advId) return
      await db.update('adventures', advId, (cur) => ({ ...cur, actions: cur.actions.filter((a) => a.id !== id), updatedAt: Date.now() }))
    },
    [advId]
  )

  const cycle = useCallback(
    async (id: string, dir: -1 | 1) => {
      if (!advId) return
      await db.update('adventures', advId, (cur) => ({
        ...cur,
        actions: cur.actions.map((a) => {
          if (a.id !== id || !a.alternates?.length) return a
          const i = a.alternates.indexOf(a.text)
          const n = a.alternates.length
          const next = a.alternates[(((i < 0 ? n - 1 : i) + dir) % n + n) % n]
          // Each version keeps its own game state.
          return withVersion(a, next)
        })
      }))
      void trackPassage(advId, id)
    },
    [advId]
  )

  /** Character creator / empty openings: let the AI write the first scene. */
  const generateOpening = useCallback(async () => {
    await generate()
  }, [generate])

  const announce = useCallback(
    async (names: string[]) => {
      if (!advId || running.current || !names.length) return
      setFreshId(undefined)
      await append(joinAction(names))
    },
    [advId, append]
  )

  return {
    streaming,
    busy: !!streaming || scripting || !!aside,
    freshId,
    lastCtx,
    pending,
    thoughts,
    autoplay,
    aside,
    submit,
    command,
    removeAside,
    continueStory,
    retry,
    erase,
    undo,
    redo,
    stop,
    edit,
    remove,
    cycle,
    see,
    animate,
    narrate,
    generateOpening,
    announce
  }
}
