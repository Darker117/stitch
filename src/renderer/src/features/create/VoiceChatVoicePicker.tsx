// The voice chip at the top of voice mode: which voice the conversation speaks with, and a picker to change it — your
// characters' voices and the presets of the installed local engines (only those stream in real time). Picking one
// switches the call from its next clause on and is remembered for voice chat (`voice:chatVoice`).
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, Check, ChevronDown, RotateCcw } from 'lucide-react'
import type { VoiceChatVoiceOption } from '@shared/voice-chat'
import { errorText, invoke, fileUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'
import { useVoiceChat } from '@/lib/voice-chat/conversation'
import { Popover } from '@/components/ui/overlay'
import { SearchField } from '@/components/ui/input'
import { Avatar } from '@/components/ui/misc'
import { Loader } from '@/components/ui/loader'
import { useAssetIdNsfw } from '@/components/nsfw'

const ENGINE_NAME = { kokoro: 'Kokoro', pocket: 'Pocket TTS', qwen3: 'Qwen3-TTS' } as const
const GROUPS: { id: VoiceChatVoiceOption['group']; label: string }[] = [
  { id: 'yours', label: 'Your characters' },
  { id: 'kokoro', label: 'Kokoro · fastest' },
  { id: 'pocket', label: 'Pocket TTS' },
  { id: 'qwen3', label: 'Qwen3-TTS' }
]

function CharacterAvatar({ assetId, name }: { assetId?: string; name: string }): React.JSX.Element {
  const asset = useDoc('assets', assetId)
  const nsfw = useAssetIdNsfw(assetId)
  return <Avatar src={asset ? fileUrl(asset.path) : undefined} name={name} size={22} blur={nsfw.blur} />
}

export function VoiceChatVoicePicker(): React.JSX.Element | null {
  const voice = useVoiceChat((s) => s.voice)
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [list, setList] = useState<{ options: VoiceChatVoiceOption[]; current?: string }>()
  const [busy, setBusy] = useState<string>()

  useEffect(() => {
    if (!open) return
    void invoke('voice:chatVoices').then(setList, (err) => toast.error("Couldn't list the voices", errorText(err)))
  }, [open])

  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase()
    const hit = (o: VoiceChatVoiceOption): boolean => !needle || `${o.name} ${o.detail ?? ''}`.toLowerCase().includes(needle)
    return GROUPS.map((g) => ({ ...g, items: (list?.options ?? []).filter((o) => o.group === g.id && hit(o)) })).filter((g) => g.items.length)
  }, [list, q])

  if (!voice) return null

  const choose = async (o: VoiceChatVoiceOption | null): Promise<void> => {
    setBusy(o?.key ?? 'default')
    try {
      await useVoiceChat.getState().setVoice(o?.pick ?? null)
      setList((l) => (l ? { ...l, current: o?.key } : l))
      setOpen(false)
      setQ('')
    } catch (err) {
      toast.error("Couldn't switch the voice", errorText(err))
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      align="center"
      className="w-[320px] p-0"
      trigger={
        <motion.button
          type="button"
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0 }}
          aria-label={`Voice: ${voice.name} — change`}
          className="milled flex items-center gap-1.5 rounded-full py-1 pr-2 pl-3 text-[12px] text-fg-2 transition-colors hover:text-fg"
        >
          <span className="glow-accent grid place-items-center [&>svg]:size-3.5">
            <AudioLines />
          </span>
          {voice.name}
          <span className="text-fg-3">· {ENGINE_NAME[voice.engine]}</span>
          <ChevronDown className={cn('size-3.5 text-fg-3 transition-transform duration-200', open && 'rotate-180')} />
        </motion.button>
      }
    >
      <div className="flex flex-col">
        <div className="flex items-center justify-between gap-2 px-3.5 pt-3 pb-2">
          <span className="label-caps">Voice for voice chat</span>
          {list?.current && (
            <button type="button" onClick={() => void choose(null)} className="flex items-center gap-1 text-[11.5px] text-fg-3 transition-colors hover:text-fg">
              <RotateCcw className="size-3" /> Default voice
            </button>
          )}
        </div>
        <div className="px-2.5 pb-2">
          <SearchField value={q} onChange={setQ} placeholder="Search voices" autoFocus />
        </div>
        <div className="max-h-[min(380px,60vh)] overflow-y-auto px-1.5 pb-1.5">
          {!list ? (
            <div className="grid h-24 place-items-center">
              <Loader className="size-5" />
            </div>
          ) : !groups.length ? (
            <p className="px-3 py-6 text-center text-[12px] text-fg-3">{q ? `No voice matches “${q}”.` : 'No local voice is installed — add Kokoro, Pocket TTS or Qwen3-TTS in Generate → Voice.'}</p>
          ) : (
            groups.map((g) => (
              <div key={g.id} className="pb-1">
                <div className="px-2 pt-2 pb-1 text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">{g.label}</div>
                {g.items.map((o) => {
                  const on = list.current === o.key
                  return (
                    <button
                      key={o.key}
                      type="button"
                      disabled={!!busy}
                      onClick={() => void choose(o)}
                      className={cn('flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left transition-colors', on ? 'bg-white/[0.07]' : 'hover:bg-white/[0.04]')}
                    >
                      {o.group === 'yours' ? (
                        <CharacterAvatar assetId={o.avatarAssetId} name={o.name} />
                      ) : (
                        <span className="grid size-[22px] shrink-0 place-items-center rounded-full bg-white/[0.06] text-fg-3 [&>svg]:size-3">
                          <AudioLines />
                        </span>
                      )}
                      <span className="min-w-0 flex-1">
                        <span className={cn('block truncate text-[12.5px] font-medium', on ? 'text-fg' : 'text-fg-2')}>{o.name}</span>
                        {o.detail && <span className="block truncate text-[11px] text-fg-3">{o.detail}</span>}
                      </span>
                      <AnimatePresence initial={false}>
                        {busy === o.key ? (
                          <Loader className="size-4" />
                        ) : on ? (
                          <motion.span initial={{ opacity: 0, scale: 0.6 }} animate={{ opacity: 1, scale: 1 }} transition={{ duration: 0.18, ease }} className="text-accent">
                            <Check className="size-3.5" />
                          </motion.span>
                        ) : null}
                      </AnimatePresence>
                    </button>
                  )
                })}
              </div>
            ))
          )}
        </div>
      </div>
    </Popover>
  )
}
