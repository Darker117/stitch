// Voice mode for a chat: the orb, live captions and the call controls over the conversation. Collapsed (the chevron,
// or leaving the chat) it becomes the floating capsule (`components/shell/voice-float.tsx`) and the call goes on. The
// conversation itself is `lib/voice-chat` — this only shows it, sets it up the first time (the listening models) and
// starts / ends it. The orb is a control too: a tap (or Space) stops what it's saying, held down it keeps the floor for
// you — nothing ends your turn until you let go. The header has the voice (picker), how much the model thinks (the chat's effort), the call's
// settings (how long it waits through pauses, the conversation style), the context ring and the audio devices. In a Haru
// call (`@shared/haru`) the model is Haru itself: no effort or context, and its own setup card (`HaruSetup`).
import { useEffect, useState } from 'react'
import { nanoid } from 'nanoid'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronDown, Hourglass, Mic, MicOff, X } from 'lucide-react'
import type { Chat, ID, VoiceChatMode, VoicePatience } from '@shared/types'
import type { ThinkingEffort } from '@shared/llm-params'
import { PATIENCE_LABEL, type VoiceChatStatus } from '@shared/voice-chat'
import { HARU_STEP_LABEL, type HaruStatus } from '@shared/haru'
import { errorText, invoke, on } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring, springSoft } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { useOffline } from '@/lib/offline'
import { useVoiceChat, voiceLevels, type VoicePhase } from '@/lib/voice-chat/conversation'
import { endVoiceChat, tail, useVoiceView, VOICE_LABEL } from '@/lib/voice-chat/view'
import { VoiceOrb } from '@/components/voice-orb'
import { AudioDeviceButton } from '@/components/audio-devices'
import { Button, IconButton } from '@/components/ui/button'
import { Segmented, SwitchRow } from '@/components/ui/controls'
import { Popover } from '@/components/ui/overlay'
import { Loader } from '@/components/ui/loader'
import { ProgressBar } from '@/components/ui/misc'
import { compactChat } from '@/lib/agent/compact'
import { effortOf } from '@/lib/agent/context'
import { areaLlm } from '@/lib/llm'
import { db } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { engineFor, useAgent, usesChatModel } from '@/stores/agents'
import { toast } from '@/stores/toast'
import { VoiceChatVoicePicker } from './VoiceChatVoicePicker'
import { ContextRing } from './ContextMeter'
import { EffortPill } from './EffortControl'

const gb = (bytes: number): string => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`)

function useChatStatus(): [VoiceChatStatus | undefined, () => void] {
  const [status, setStatus] = useState<VoiceChatStatus>()
  const refresh = (): void => void invoke('voice:chatStatus').then(setStatus, () => {})
  useEffect(() => {
    refresh()
    return on('voice:chat', setStatus)
  }, [])
  return [status, refresh]
}

function useHaruStatus(on_: boolean): [HaruStatus | undefined, () => void] {
  const [status, setStatus] = useState<HaruStatus>()
  const refresh = (): void => void invoke('voice:haruStatus').then(setStatus, () => {})
  useEffect(() => {
    if (!on_) return
    refresh()
    return on('voice:haru', setStatus)
  }, [on_])
  return [status, refresh]
}

/**
 * The full view of a chat's voice mode. Mounted by the chat page while it's expanded (`useVoiceView`); collapsing it
 * or leaving the chat leaves the call running in the floating capsule.
 */
export function VoiceMode({ chat }: { chat: Chat }): React.JSX.Element {
  const navigate = useNavigate()
  const compact = useCompact()
  const [status, refresh] = useChatStatus()
  const [installErr, setInstallErr] = useState<string>()
  const phase = useVoiceChat((s) => (s.chatId === chat.id ? s.phase : 'off'))
  const { muted, heard, said, voice, error, latency, working, tickMs, thinkingSince, lastTurn, mode, holding } = useVoiceChat()
  const style = useSettings((s) => (useOffline.getState().phoneVoice ? 'turns' : (s.settings?.voiceChat?.mode ?? 'turns')))
  const haru = style === 'haru'
  const [haruStatus, refreshHaru] = useHaruStatus(haru)
  const [haruErr, setHaruErr] = useState<string>()
  // A voice being added from the call (the picker's "Get", the Kokoro offer): the voice engine is busy installing it.
  const adding = !!status?.ready && !!status.installing
  // Haru calls need voice chat's listening (the transcript) and Haru itself.
  const ready = !!status?.ready && !adding && (!haru || !!haruStatus?.ready)
  // A harness agent with a model of its own keeps its own limits.
  const ownModel = engineFor(chat) !== 'stitch' && !usesChatModel(useAgent(chat.agent?.agentId ?? 'stitch'))
  const llm = ownModel ? undefined : (chat.llm ?? areaLlm('chat'))
  // How much it thinks before it answers: the chat's own effort (off unless set — voice answers fastest without it).
  const setEffort = async (e: ThinkingEffort): Promise<void> => {
    const { voicePatch } = await import('@/lib/voice-chat/conversation')
    if (!voicePatch(chat.id, (c) => ({ ...c, effort: e }))) await db.patch('chats', chat.id, { effort: e })
  }
  const compactNow = async (): Promise<void> => {
    const r = await compactChat(chat.id)
    if (!r.ok) toast.error('Couldn’t compact', r.error)
    else if (r.error) toast.info(r.error)
    else toast.success('Session compacted', r.folded ? `${r.folded} messages folded into a summary` : undefined)
  }

  // Start once everything is in place (a call already running on this chat just comes back up; a stopped one is
  // restarted with Try again). The call outlives this view: only ending it hangs up.
  useEffect(() => {
    if (!ready) return
    const vc = useVoiceChat.getState()
    if (vc.chatId !== chat.id || vc.phase === 'off') void vc.start(chat.id, { llm: chat.llm })
  }, [ready, chat.id])

  const end = endVoiceChat
  const toggleMute = (): void => useVoiceChat.getState().setMuted(!useVoiceChat.getState().muted)
  // The orb / Space: down = stop what it's saying and hold the floor, up = let go (a tap just stops it).
  const press = (down: boolean): void => useVoiceChat.getState().hold(down)

  useEffect(() => {
    // Not while typing, on a control, or inside a popover / menu / dialog (Esc closes those, Space presses buttons).
    const elsewhere = (e: KeyboardEvent, controls = false): boolean =>
      e.target instanceof HTMLElement && !!e.target.closest(`input, textarea, select, [contenteditable], [role="dialog"], [role="menu"], [role="listbox"]${controls ? ', button, a, [role="button"]' : ''}`)
    const key = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return
      if (e.code === 'Space' && !e.ctrlKey && !e.metaKey && !e.altKey && ready && !elsewhere(e, true)) {
        e.preventDefault()
        if (!e.repeat) press(true)
        return
      }
      if (e.repeat || elsewhere(e)) return
      if (e.key === 'Escape') {
        e.preventDefault()
        end()
      } else if (e.key.toLowerCase() === 'm' && !e.ctrlKey && !e.metaKey && !e.altKey && ready) toggleMute()
    }
    const up = (e: KeyboardEvent): void => {
      if (e.code === 'Space') press(false)
    }
    // Letting go outside the window still lets go.
    const blur = (): void => press(false)
    window.addEventListener('keydown', key)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('keydown', key)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', blur)
      press(false)
    }
  }, [ready])

  const install = async (): Promise<void> => {
    setInstallErr(undefined)
    try {
      await invoke('voice:chatInstall')
    } catch (err) {
      setInstallErr(errorText(err))
    }
    refresh()
  }
  const installHaru = async (): Promise<void> => {
    setHaruErr(undefined)
    try {
      await invoke('voice:haruInstall')
    } catch (err) {
      setHaruErr(errorText(err))
    }
    refreshHaru()
  }

  const orbPhase: VoicePhase = ready ? phase : 'connecting'
  // Live words: theirs while they talk, the reply as it's heard (the latest lines — never a wall of text).
  const caption = phase === 'speaking' && said ? { who: 'ai', text: tail(said, 26) } : heard ? { who: 'you', text: tail(heard, 26) } : null
  // What they said last stays above the reply while it's being thought of and spoken.
  const asked = mode === 'turns' && lastTurn && (phase === 'thinking' || phase === 'speaking') && caption?.who !== 'you' ? lastTurn : ''
  const statusLine = !status
    ? ''
    : adding
      ? 'Adding a voice'
      : !ready
        ? haru && status.ready
          ? 'Set up Haru'
          : 'Set up voice chat'
        : muted && phase !== 'error'
          ? 'Muted'
          : holding
            ? 'Take your time'
            : VOICE_LABEL[phase]
  /** Natural turns and micro-turns can be stopped by hand; holding the floor is natural turns'. */
  const stoppable = ready && mode !== 'haru' && phase !== 'error' && phase !== 'connecting'

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.35, ease }}
      className="absolute inset-0 z-30 flex flex-col items-center overflow-hidden bg-[color-mix(in_oklab,var(--bg)_95%,transparent)] backdrop-blur-2xl"
    >
      <div className="flex h-12 w-full shrink-0 items-center justify-between px-4 max-md:h-13 max-md:px-2">
        <IconButton label="Show the chat — keep talking" size="lg" onClick={() => useVoiceView.getState().collapse()} disabled={!ready} className="rounded-xl">
          <ChevronDown className="size-4.5" />
        </IconButton>
        {/* The voice it speaks with — click to pick another (switches mid-call). */}
        <AnimatePresence>{voice && ready && <VoiceChatVoicePicker />}</AnimatePresence>
        <div className="flex items-center gap-1">
          {/* How much the model thinks before it answers (models that think). */}
          {llm && ready && !haru && <EffortPill value={chat.effort} support={effortOf(llm)} onChange={(e) => void setEffort(e)} llm={llm} voice className="h-9" />}
          <CallSettings disabled={!status?.ready} />
          {/* How full the conversation is, and the model's token limits (context length, longest reply). Haru keeps its own. */}
          {!haru && <ContextRing usage={chat.usage} llm={llm} voice effort={chat.effort} harness={engineFor(chat) !== 'stitch'} onCompact={compactNow} className="size-9 rounded-xl" />}
          <AudioDeviceButton />
        </div>
      </div>

      <div className="flex min-h-0 w-full flex-1 flex-col items-center justify-center px-6 max-md:px-4">
        {/* The orb is the call's big button: a tap stops what it's saying, held down it keeps the floor for you. */}
        <motion.div
          initial={{ scale: 0.6, opacity: 0 }}
          animate={{ scale: holding ? 0.94 : 1, opacity: 1 }}
          transition={{ ...springSoft, opacity: { duration: 0.6, ease } }}
          role={stoppable ? 'button' : undefined}
          tabIndex={-1}
          aria-label={stoppable ? (mode === 'turns' ? 'Stop it talking — hold to keep talking without being answered' : 'Stop it talking') : undefined}
          aria-pressed={stoppable && mode === 'turns' ? holding : undefined}
          onPointerDown={
            stoppable
              ? (e) => {
                  if (e.button !== 0) return
                  e.currentTarget.setPointerCapture(e.pointerId)
                  if (mode === 'turns') press(true)
                  else useVoiceChat.getState().interrupt()
                }
              : undefined
          }
          onPointerUp={stoppable ? () => press(false) : undefined}
          onPointerCancel={stoppable ? () => press(false) : undefined}
          className={cn('rounded-full outline-none select-none', stoppable && 'cursor-pointer touch-none')}
        >
          <VoiceOrb size={compact ? 300 : 420} phase={orbPhase} levels={voiceLevels} muted={muted} className="-my-10 max-md:-my-6" />
        </motion.div>

        <div className="mt-2 flex h-6 items-center gap-2">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={statusLine} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.22, ease }} className="flex items-center gap-2 text-[13px] font-medium text-fg-2">
              {(phase === 'connecting' || (status && !ready && status.installing)) && <Loader className="size-4" />}
              {statusLine}
            </motion.div>
          </AnimatePresence>
          {thinkingSince && phase === 'thinking' && ready ? <ThinkingFor since={thinkingSince} /> : latency !== undefined && phase !== 'error' && ready && <span className="text-[11px] text-fg-3 tabular-nums">· replied in {(latency / 1000).toFixed(2)} s</span>}
        </div>
        {/* Agent mode: what it's doing in the app for them while the call goes on (they can steer it by talking). */}
        <AnimatePresence>
          {working && ready && phase !== 'error' && (
            <motion.div
              key="working"
              initial={{ opacity: 0, y: 4, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: -4, scale: 0.96 }}
              transition={spring}
              className="milled mt-2 flex max-w-[420px] items-center gap-2 rounded-full px-3 py-1 text-[11.5px] text-fg-2"
              title="Working in the app — talk to change or stop it"
            >
              <Loader className="size-3.5" />
              <span className="truncate first-letter:uppercase">{working}</span>
            </motion.div>
          )}
        </AnimatePresence>

        {ready ? (
          <div className="mt-5 flex min-h-[118px] w-full max-w-[560px] flex-col items-center justify-start gap-2">
            <AnimatePresence initial={false}>
              {asked && (
                <motion.p
                  key={asked}
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.25, ease }}
                  className="line-clamp-1 max-w-full text-center text-[12.5px] text-fg-3"
                  title={asked}
                >
                  “{tail(asked, 18)}”
                </motion.p>
              )}
            </AnimatePresence>
            <AnimatePresence mode="wait" initial={false}>
              {phase === 'error' ? (
                <motion.div key="err" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex flex-col items-center gap-3 text-center">
                  <div className="text-[13px] text-danger">{error}</div>
                  <Button size="sm" onClick={() => void useVoiceChat.getState().start(chat.id, { llm: chat.llm })}>
                    Try again
                  </Button>
                </motion.div>
              ) : caption?.text ? (
                <motion.p
                  key={caption.who}
                  initial={{ opacity: 0, y: 6, filter: 'blur(4px)' }}
                  animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                  exit={{ opacity: 0, y: -6, filter: 'blur(4px)' }}
                  transition={{ duration: 0.3, ease }}
                  className={cn('line-clamp-3 text-center text-[17px] leading-[1.45] max-md:text-[16px]', caption.who === 'you' ? 'text-fg-3' : 'text-fg')}
                >
                  {caption.text}
                </motion.p>
              ) : (
                <motion.p key="hint" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="text-center text-[12.5px] text-fg-3">
                  {phase === 'connecting'
                    ? mode === 'haru'
                      ? <HaruStarting status={haruStatus} />
                      : 'Warming up the voice…'
                    : mode === 'haru'
                      ? muted
                        ? 'Unmute to talk'
                        : 'Just talk — Haru listens and talks at the same time'
                      : holding
                        ? 'It won’t answer until you let go'
                        : phase === 'speaking' || phase === 'thinking'
                          ? compact
                            ? 'It hears you while it talks — cut in, or tap the orb'
                            : 'It hears you while it talks — cut in, or press Space to stop it'
                          : muted
                            ? 'Unmute to talk'
                            : mode === 'turns'
                              ? compact
                                ? 'Just start talking — hold the orb to take your time'
                                : 'Just start talking — hold Space to take your time'
                              : 'Just start talking'}
                </motion.p>
              )}
            </AnimatePresence>
          </div>
        ) : status?.ready && haru ? (
          haruStatus && <HaruSetup status={haruStatus} error={haruErr} onInstall={() => void installHaru()} />
        ) : (
          status && <Setup status={status} error={installErr} onInstall={() => void install()} onVoices={() => navigate('/generate/voice')} />
        )}
        <AnimatePresence>
          {error && ready && phase !== 'error' && (
            <motion.div key={error} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="mt-2 max-w-[440px] text-center text-[11.5px] text-danger">
              {error}
            </motion.div>
          )}
        </AnimatePresence>
        {voice?.note && ready && <div className="mt-2 max-w-[440px] text-center text-[11.5px] text-fg-3">{voice.note}</div>}
        {/* A slow voice and no real-time one on this PC: get Kokoro from here (the call picks up again with it). */}
        {voice?.offer && ready && mode !== 'haru' && (
          <Button
            size="sm"
            className="mt-2"
            onClick={() =>
              void useVoiceChat
                .getState()
                .addVoice(voice.offer!.engine)
                .then(
                  () => toast.success('Kokoro is installed', 'Voice chat speaks with it now.'),
                  (err) => toast.error("Couldn't install Kokoro", errorText(err))
                )
            }
          >
            Get Kokoro — answers in real time · {gb(voice.offer.bytes)}
          </Button>
        )}
        {mode === 'haru' && ready && phase !== 'error' && <div className="mt-2 max-w-[440px] text-center text-[11.5px] text-fg-3">Haru is a conversation model: it talks with you, but can’t do things in the app or look anything up.</div>}
        {/* Duplex asks the model every 0.6 s: a model that takes much longer makes the call slow to react. */}
        {mode === 'micro' && tickMs !== undefined && tickMs > 1500 && ready && phase !== 'error' && (
          <div className="mt-2 max-w-[440px] text-center text-[11.5px] text-fg-3">
            This model takes {(tickMs / 1000).toFixed(1)} s a moment, so it reacts slowly. A smaller or faster model — or one on a single GPU — makes the call much snappier.
          </div>
        )}
      </div>

      <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ ...spring, delay: 0.1 }} className="flex shrink-0 items-center gap-4 pt-4 pb-10 max-md:pb-8">
        <IconButton label={muted ? 'Unmute (M)' : 'Mute (M)'} variant="secondary" active={muted} disabled={!ready} onClick={toggleMute} className="size-14 rounded-full max-md:size-15">
          {muted ? <MicOff className="size-5.5" /> : <Mic className="size-5.5" />}
        </IconButton>
        <IconButton label="End voice chat (Esc)" variant="secondary" onClick={end} className="clay-danger size-14 rounded-full text-danger hover:text-danger max-md:size-15">
          <X className="size-5.5" />
        </IconButton>
      </motion.div>
    </motion.div>
  )
}

/** "Thinking · 4 s" while the model thinks before it answers. */
function ThinkingFor({ since }: { since: number }): React.JSX.Element {
  const [, setNow] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const secs = Math.max(0, Math.round((Date.now() - since) / 1000))
  return <span className="text-[11px] text-fg-3 tabular-nums">· {secs} s</span>
}

const PATIENCE_ITEMS = (Object.keys(PATIENCE_LABEL) as VoicePatience[]).map((value) => ({ value, label: PATIENCE_LABEL[value].label }))

/** The call's settings: how long it waits through your pauses, and the conversation style. */
function CallSettings({ disabled }: { disabled?: boolean }): React.JSX.Element {
  const patience = useSettings((s) => s.settings?.voiceChat?.patience ?? 'normal')
  const mode = useSettings((s) => s.settings?.voiceChat?.mode ?? 'turns')
  const reactions = useSettings((s) => s.settings?.voiceChat?.reactions !== false)
  return (
    <Popover
      align="end"
      className="w-[300px] p-3.5"
      onOpenAutoFocus={(e) => e.preventDefault()}
      trigger={
        <IconButton label="How long it waits — voice chat settings" size="lg" disabled={disabled} className="rounded-xl">
          <Hourglass className="size-4" />
        </IconButton>
      }
    >
      <div className="flex flex-col gap-3.5">
        {mode !== 'haru' && (
        <div className="flex flex-col gap-1.5">
          <span className="label-caps">Wait for me</span>
          <Segmented<VoicePatience> size="sm" value={patience} onChange={(p) => void useVoiceChat.getState().setPatience(p)} items={PATIENCE_ITEMS} className="w-full [&>button]:flex-1 [&>button]:justify-center" />
          <span className="text-[11.5px] text-fg-3">{PATIENCE_LABEL[patience].hint}. It answers once it’s sure you’re done — talk over it any time to stop it.</span>
        </div>
        )}
        <div className="flex flex-col gap-1.5">
          <span className="label-caps">Conversation</span>
          <Segmented<VoiceChatMode>
            size="sm"
            value={mode}
            onChange={(m) => void useVoiceChat.getState().setMode(m)}
            items={[
              { value: 'turns', label: 'Natural turns' },
              { value: 'micro', label: 'Micro-turns' },
              { value: 'haru', label: 'Haru' }
            ]}
            className="w-full [&>button]:flex-1 [&>button]:justify-center"
          />
          <span className="text-[11.5px] text-fg-3">
            {mode === 'turns'
              ? 'It answers each turn in one reply, thinks first when its effort is on, and keeps the chat tidy: one message per turn.'
              : mode === 'micro'
                ? 'Experimental: the model decides every moment whether to speak — it can say “mm-hm” and waits for your pause too, but it can’t think first.'
                : 'Haru-4B hears you and talks at the same time, like a phone call, in the voice you pick. It’s only a conversation partner: no tools, no thinking, and not a source of facts.'}
          </span>
        </div>
        {mode === 'turns' && (
          <SwitchRow
            label="React while I talk"
            help="“Mm-hm” at a pause, a laugh when you laugh — and now and then it cuts in for real when something lands."
            checked={reactions}
            onChange={(v) => void useSettings.getState().update({ voiceChat: { reactions: v } })}
          />
        )}
      </div>
    </Popover>
  )
}

function Setup({ status, error, onInstall, onVoices }: { status: VoiceChatStatus; error?: string; onInstall: () => void; onVoices: () => void }): React.JSX.Element {
  const inst = status.installing
  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={spring} className="glass hairline mt-6 w-full max-w-[440px] rounded-2xl p-4 text-[12.5px] text-fg-2">
      {status.remote ? (
        <p>Voice chat runs on this PC, but Stitch Voice is set to a server on another machine (Connectors → Stitch Voice).</p>
      ) : status.phone ? (
        <>
          <p className="text-fg">Talk out loud with no PC.</p>
          <p className="mt-1.5">
            On its own, this phone listens and answers with a model that hears and speaks: LFM3-Omni (about 1.6 GB). Get it once and voice chat works anywhere — it waits until you’re done and stops when you cut in.
          </p>
          {useOffline.getState().openModels && (
            <Button size="sm" variant="primary" className="mt-3" onClick={() => useOffline.getState().openModels?.('text')}>
              Get LFM3-Omni
            </Button>
          )}
        </>
      ) : inst ? (
        <div className="flex items-center gap-3">
          <Loader className="size-8" />
          <div className="min-w-0">
            <div className="font-medium text-fg">
              {inst.label} <span className="text-fg-3">· step {inst.step} of {inst.steps}</span>
            </div>
            {inst.detail && <div className="mt-0.5 truncate text-[11.5px] text-fg-3">{inst.detail}</div>}
          </div>
        </div>
      ) : (
        <>
          <p className="text-fg">Talk with the chat's model, out loud.</p>
          <p className="mt-1.5">
            Voice chat listens on this PC while it talks: it waits until you’re done, answers in a voice, goes “mm-hm” while you talk and stops the moment you talk over it. Ask it to do things in the app and it gets on with them while you keep talking.
          </p>
          <p className="mt-1.5">
            {status.adds
              ? `This sets up Kokoro, the voice that answers in real time (${gb(status.adds.bytes)})${status.adds.runtime ? `, the voice engine it runs in (${gb(status.adds.runtime)})` : ''} and the listening models, which run on the processor.`
              : 'The listening models download once and run on the processor.'}
          </p>
          {(error || status.error) && <p className="mt-2 text-danger">{error || status.error}</p>}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button size="sm" variant="primary" onClick={onInstall}>
              Download and set up · {gb(status.downloadBytes)}
            </Button>
            {status.adds && (
              <Button size="sm" onClick={onVoices}>
                Other voices
              </Button>
            )}
          </div>
        </>
      )}
    </motion.div>
  )
}

/** What a Haru call is doing while it gets ready (`HaruStatus.step`), and how long it's been at it. */
function HaruStarting({ status }: { status?: HaruStatus }): React.JSX.Element {
  const [, tick] = useState(0)
  const step = status?.step
  useEffect(() => {
    if (!step) return
    const t = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [step])
  if (!step) return <>Haru is getting ready…</>
  const gpu = status?.gpu?.name
  const label = gpu && (step.step === 'room' || step.step === 'load') ? HARU_STEP_LABEL[step.step].replace('the GPU', `the ${gpu}`) : HARU_STEP_LABEL[step.step]
  const secs = Math.max(0, Math.round((Date.now() - step.startedAt) / 1000))
  return (
    <>
      {label}… <span className="tabular-nums">{secs} s</span>
    </>
  )
}

/** Haru's setup: its own Python, PyTorch and the 10.5 GB model — once, when the user asks. */
function HaruSetup({ status, error, onInstall }: { status: HaruStatus; error?: string; onInstall: () => void }): React.JSX.Element {
  const inst = status.installing
  const pct = inst?.total ? (inst.received ?? 0) / inst.total : undefined
  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={spring} className="glass hairline mt-6 w-full max-w-[440px] rounded-2xl p-4 text-[12.5px] text-fg-2">
      {inst ? (
        <div className="flex items-center gap-3">
          <Loader className="size-8" />
          <div className="min-w-0 flex-1">
            <div className="font-medium text-fg">
              {inst.label} <span className="text-fg-3">· step {inst.step} of {inst.steps}</span>
            </div>
            {inst.detail && <div className="mt-0.5 truncate text-[11.5px] text-fg-3">{inst.detail}</div>}
            {pct !== undefined && <ProgressBar value={pct} className="mt-2" />}
          </div>
        </div>
      ) : (
        <>
          <p className="text-fg">Talk with Haru — it listens and speaks at the same time.</p>
          <p className="mt-1.5">
            Haru-4B (higurashi-ai, Apache-2.0) is a full-duplex speech model: it hears you while it talks, answers in a few hundred milliseconds and speaks in the voice you pick. It runs on {status.gpu ? `the ${status.gpu.name}` : 'your GPU'} and needs about 12 GB of its memory during a call. It gets its own Python environment, and the model downloads once.
          </p>
          {!status.fits && status.why && <p className="mt-2 text-warning">{status.why}</p>}
          {(error || status.error) && <p className="mt-2 text-danger">{error || status.error}</p>}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button size="sm" variant="primary" disabled={!status.fits} onClick={onInstall}>
              Download and set up · {gb(status.downloadBytes)}
            </Button>
            <Button size="sm" onClick={() => void useVoiceChat.getState().setMode('turns')}>
              Use natural turns
            </Button>
          </div>
        </>
      )}
    </motion.div>
  )
}

/** A new, empty chat for voice mode (from the start page). */
export function newVoiceChat(llm: Chat['llm'], projectId?: ID): Chat {
  const now = Date.now()
  return { id: nanoid(10), title: 'Voice chat', projectId, createdAt: now, updatedAt: now, askBeforeGenerating: false, llm, messages: [] }
}
