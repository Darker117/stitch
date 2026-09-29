// Voice mode for a chat: the orb, live captions and the call controls over the conversation (or minimised to a bar
// above the composer so the transcript stays readable). The conversation itself is `lib/voice-chat` — this only
// shows it, sets it up the first time (the listening models) and starts / ends it.
import { useEffect, useState } from 'react'
import { nanoid } from 'nanoid'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, ChevronDown, Maximize2, Mic, MicOff, X } from 'lucide-react'
import type { Chat, ID } from '@shared/types'
import type { VoiceChatStatus } from '@shared/voice-chat'
import { errorText, invoke, on } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring, springSoft } from '@/lib/motion'
import { useCompact } from '@/lib/platform'
import { useVoiceChat, voiceLevels, type VoicePhase } from '@/lib/voice-chat/conversation'
import { VoiceOrb } from '@/components/voice-orb'
import { AudioDeviceButton } from '@/components/audio-devices'
import { Button, IconButton } from '@/components/ui/button'
import { Loader } from '@/components/ui/loader'

const LABEL: Record<VoicePhase, string> = {
  off: 'Voice chat',
  connecting: 'Connecting',
  listening: 'Listening',
  hearing: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking',
  error: 'Voice chat stopped'
}

/** The latest words of a caption (live subtitles show what's being said now, not how it began). */
function tail(text: string, words: number): string {
  const w = text.trim().split(/\s+/)
  return w.length > words ? `…${w.slice(-words).join(' ')}` : text.trim()
}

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

export function VoiceMode({ chat, onClose }: { chat: Chat; onClose: () => void }): React.JSX.Element {
  const navigate = useNavigate()
  const compact = useCompact()
  const [status, refresh] = useChatStatus()
  const [installErr, setInstallErr] = useState<string>()
  const [mini, setMini] = useState(false)
  const phase = useVoiceChat((s) => (s.chatId === chat.id ? s.phase : 'off'))
  const { muted, heard, said, voice, error, latency } = useVoiceChat()
  const ready = !!status?.ready

  // Start once everything is in place; end when voice mode closes.
  useEffect(() => {
    if (!ready) return
    const vc = useVoiceChat.getState()
    if (vc.chatId !== chat.id || vc.phase === 'off' || vc.phase === 'error') void vc.start(chat.id, { llm: chat.llm })
  }, [ready, chat.id])
  useEffect(
    () => () => {
      if (useVoiceChat.getState().chatId === chat.id) useVoiceChat.getState().stop()
    },
    [chat.id]
  )

  const end = (): void => {
    useVoiceChat.getState().stop()
    onClose()
  }
  const toggleMute = (): void => useVoiceChat.getState().setMuted(!muted)

  useEffect(() => {
    const key = (e: KeyboardEvent): void => {
      if (e.target instanceof HTMLElement && e.target.closest('input, textarea, [contenteditable]')) return
      if (e.key === 'Escape') {
        e.preventDefault()
        end()
      } else if (e.key === 'm' && !e.ctrlKey && !e.metaKey && !e.altKey) toggleMute()
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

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
        : LABEL[phase]

  const controls = (small: boolean): React.JSX.Element => (
    <div className={cn('flex items-center', small ? 'gap-1.5' : 'gap-4')}>
      <IconButton
        label={muted ? 'Unmute (M)' : 'Mute (M)'}
        variant="secondary"
        active={muted}
        disabled={!ready}
        onClick={toggleMute}
        className={small ? 'size-9 rounded-full' : 'size-14 rounded-full max-md:size-15'}
      >
        {muted ? <MicOff className={small ? 'size-4' : 'size-5.5'} /> : <Mic className={small ? 'size-4' : 'size-5.5'} />}
      </IconButton>
      <IconButton label="End voice chat (Esc)" variant="secondary" onClick={end} className={cn('clay-danger text-danger hover:text-danger', small ? 'size-9 rounded-full' : 'size-14 rounded-full max-md:size-15')}>
        <X className={small ? 'size-4' : 'size-5.5'} />
      </IconButton>
    </div>
  )

  return (
    <AnimatePresence mode="popLayout" initial={false} propagate>
      {mini ? (
        <motion.div
          key="mini"
          initial={{ opacity: 0, y: 16, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 12, scale: 0.97 }}
          transition={spring}
          className="glass-strong hairline absolute inset-x-0 top-15 z-20 mx-auto flex w-[min(560px,calc(100%-24px))] items-center gap-3 rounded-full py-1 pr-1.5 pl-0.5 shadow-[0_18px_50px_-20px_rgb(0_0_0/0.7)] max-md:top-16"
        >
          <button onClick={() => setMini(false)} className="shrink-0" title="Open voice mode">
            <VoiceOrb size={48} phase={orbPhase} levels={voiceLevels} muted={muted} />
          </button>
          <div className="min-w-0 flex-1">
            <div className="label-caps text-fg-3">{statusLine}</div>
            <div className="truncate text-[13px] text-fg-2">{caption ? tail(caption.text, 10) : phase === 'error' ? error : voice ? `${voice.name} is listening` : ''}</div>
          </div>
          <IconButton label="Open voice mode" size="sm" onClick={() => setMini(false)}>
            <Maximize2 className="size-3.5" />
          </IconButton>
          {controls(true)}
        </motion.div>
      ) : (
        <motion.div
          key="full"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.35, ease }}
          className="absolute inset-0 z-30 flex flex-col items-center overflow-hidden bg-[color-mix(in_oklab,var(--bg)_95%,transparent)] backdrop-blur-2xl"
        >
          <div className="flex h-12 w-full shrink-0 items-center justify-between px-4 max-md:h-13 max-md:px-2">
            <IconButton label="Show the chat" size="lg" onClick={() => setMini(true)} disabled={!ready} className="rounded-xl">
              <ChevronDown className="size-4.5" />
            </IconButton>
            <AnimatePresence>
              {voice && (
                <motion.div initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="flex items-center gap-1.5 rounded-full border border-line bg-white/[0.03] px-3 py-1 text-[12px] text-fg-2">
                  <AudioLines className="size-3.5 text-accent" /> {voice.name}
                  <span className="text-fg-3">· {voice.engine === 'qwen3' ? 'Qwen3-TTS' : voice.engine === 'pocket' ? 'Pocket TTS' : 'Kokoro'}</span>
                </motion.div>
              )}
            </AnimatePresence>
            <AudioDeviceButton />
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
                      {phase === 'connecting' ? 'Warming up the voice…' : phase === 'speaking' || phase === 'thinking' ? 'Talk any time to interrupt' : muted ? 'Unmute to talk' : 'Just start talking'}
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
          </div>

          <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ ...spring, delay: 0.1 }} className="shrink-0 pt-4 pb-10 max-md:pb-8">
            {controls(false)}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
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
            Voice chat listens on this PC: it hears when you speak, knows when you've finished and writes down what you said — then the reply is spoken as it's written, and you can cut in any time. The listening models download once ({gb(status.downloadBytes)}) and run on the processor.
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
