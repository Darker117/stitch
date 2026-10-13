// Voice mode for a chat: the orb, live captions and the call controls over the conversation. Collapsed (the chevron,
// or leaving the chat) it becomes the floating capsule (`components/shell/voice-float.tsx`) and the call goes on. The
// conversation itself is `lib/voice-chat` — this only shows it, sets it up the first time (the listening models) and
// starts / ends it.
import { useEffect, useState } from 'react'
import { nanoid } from 'nanoid'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ChevronDown, Mic, MicOff, X } from 'lucide-react'
import type { Chat, ID } from '@shared/types'
import type { VoiceChatStatus } from '@shared/voice-chat'
import { errorText, invoke, on } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring, springSoft } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { useVoiceChat, voiceLevels, type VoicePhase } from '@/lib/voice-chat/conversation'
import { endVoiceChat, tail, useVoiceView, VOICE_LABEL } from '@/lib/voice-chat/view'
import { VoiceOrb } from '@/components/voice-orb'
import { AudioDeviceButton } from '@/components/audio-devices'
import { Button, IconButton } from '@/components/ui/button'
import { Loader } from '@/components/ui/loader'
import { compactChat } from '@/lib/agent/compact'
import { defaultLlm } from '@/lib/llm'
import { engineFor, useAgent, usesChatModel } from '@/stores/agents'
import { toast } from '@/stores/toast'
import { VoiceChatVoicePicker } from './VoiceChatVoicePicker'
import { ContextRing } from './ContextMeter'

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
  const { muted, heard, said, voice, error, latency, working, tickMs } = useVoiceChat()
  const ready = !!status?.ready
  // A harness agent with a model of its own keeps its own limits.
  const ownModel = engineFor(chat) !== 'stitch' && !usesChatModel(useAgent(chat.agent?.agentId ?? 'stitch'))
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

  useEffect(() => {
    const key = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.repeat) return
      // Not while typing, and not inside a popover / menu / dialog (Esc closes those).
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable], [role="dialog"], [role="menu"], [role="listbox"]')) return
      if (e.key === 'Escape') {
        e.preventDefault()
        end()
      } else if (e.key.toLowerCase() === 'm' && !e.ctrlKey && !e.metaKey && !e.altKey && ready) toggleMute()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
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

  const orbPhase: VoicePhase = ready ? phase : 'connecting'
  const caption = phase === 'speaking' ? { who: 'ai', text: tail(said, 30) } : heard ? { who: 'you', text: tail(heard, 30) } : null
  const statusLine = !status
    ? ''
    : !ready
      ? 'Set up voice chat'
      : muted && phase !== 'error'
        ? 'Muted'
        : VOICE_LABEL[phase]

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
        <AnimatePresence>{voice && <VoiceChatVoicePicker />}</AnimatePresence>
        <div className="flex items-center gap-1">
          {/* How full the conversation is, and the model's token limits (context length, longest reply). */}
          <ContextRing usage={chat.usage} llm={ownModel ? undefined : (chat.llm ?? defaultLlm())} voice effort={chat.effort} harness={engineFor(chat) !== 'stitch'} onCompact={compactNow} className="size-9 rounded-xl" />
          <AudioDeviceButton />
        </div>
      </div>

      <div className="flex min-h-0 w-full flex-1 flex-col items-center justify-center px-6 max-md:px-4">
        <motion.div initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ ...springSoft, opacity: { duration: 0.6, ease } }}>
          <VoiceOrb size={compact ? 300 : 420} phase={orbPhase} levels={voiceLevels} muted={muted} className="-my-10 max-md:-my-6" />
        </motion.div>

        <div className="mt-2 flex h-6 items-center gap-2">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={statusLine} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.22, ease }} className="flex items-center gap-2 text-[13px] font-medium text-fg-2">
              {(phase === 'connecting' || (status && !ready && status.installing)) && <Loader className="size-4" />}
              {statusLine}
            </motion.div>
          </AnimatePresence>
          {latency !== undefined && phase !== 'error' && ready && <span className="text-[11px] text-fg-3 tabular-nums">· replied in {(latency / 1000).toFixed(2)} s</span>}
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
          <div className="mt-5 flex min-h-[96px] w-full max-w-[560px] items-start justify-center">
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
                  {phase === 'connecting' ? 'Warming up the voice…' : phase === 'speaking' || phase === 'thinking' ? 'It hears you while it talks — just cut in' : muted ? 'Unmute to talk' : 'Just start talking'}
                </motion.p>
              )}
            </AnimatePresence>
          </div>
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
        {/* Duplex asks the model every 0.6 s: a model that takes much longer makes the call slow to react. */}
        {tickMs !== undefined && tickMs > 1500 && ready && phase !== 'error' && (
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

function Setup({ status, error, onInstall, onVoices }: { status: VoiceChatStatus; error?: string; onInstall: () => void; onVoices: () => void }): React.JSX.Element {
  const inst = status.installing
  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={spring} className="glass hairline mt-6 w-full max-w-[440px] rounded-2xl p-4 text-[12.5px] text-fg-2">
      {status.remote ? (
        <p>Voice chat runs on this PC, but Stitch Voice is set to a server on another machine (Connectors → Stitch Voice).</p>
      ) : !status.engine ? (
        <>
          <p>Voice chat speaks with a local voice. Install Kokoro (the fastest), Pocket TTS or Qwen3-TTS first.</p>
          <Button size="sm" className="mt-3" onClick={onVoices}>
            Open voices
          </Button>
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
            Voice chat listens on this PC while it talks: every moment the model hears what you just said and decides whether to speak or listen — so it can go “mm-hm”, wait while you think, and stop when you cut in. Ask it to do things in the app and it gets on with them while you keep talking. The listening models download once ({gb(status.downloadBytes)}) and run on the processor.
          </p>
          {(error || status.error) && <p className="mt-2 text-danger">{error || status.error}</p>}
          <Button size="sm" variant="primary" className="mt-3" onClick={onInstall}>
            Download and set up · {gb(status.downloadBytes)}
          </Button>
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
