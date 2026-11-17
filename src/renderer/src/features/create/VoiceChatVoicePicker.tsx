// The voice chip at the top of voice mode: which voice the conversation speaks with, and a picker to change it — your
// characters' voices, the presets of the installed local engines and your ElevenLabs account's voices (with the model
// they speak with: Eleven v4 Turbo performs audio tags in real time). Picking one switches the call from its next clause
// on — the old voice's model is let go, the new one says a line so you hear it — and is remembered for voice chat
// (`voice:chatVoice`). Local engines that aren't on this PC yet are listed too, with a button that installs them
// (`voice:chatAddVoice`): a PC set up with Qwen3-TTS alone showed nothing but its nine speakers here.
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { AudioLines, Check, ChevronDown, Download, RotateCcw } from 'lucide-react'
import type { VoiceChatElevenModels, VoiceChatEngineOffer, VoiceChatVoiceOption } from '@shared/voice-chat'
import { errorText, invoke, fileUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'
import { useVoiceChat } from '@/lib/voice-chat/conversation'
import { Popover, Select } from '@/components/ui/overlay'
import { Button } from '@/components/ui/button'
import { SearchField } from '@/components/ui/input'
import { Avatar } from '@/components/ui/misc'
import { Loader } from '@/components/ui/loader'
import { useAssetIdNsfw } from '@/components/nsfw'

const ENGINE_NAME = { kokoro: 'Kokoro', pocket: 'Pocket TTS', qwen3: 'Qwen3-TTS', elevenlabs: 'ElevenLabs', phone: 'This phone', haru: 'Haru' } as const
const GROUPS: { id: VoiceChatVoiceOption['group']; label: string }[] = [
  { id: 'yours', label: 'Your characters' },
  { id: 'phone', label: 'This phone · no PC needed' },
  { id: 'elevenlabs', label: 'ElevenLabs · uses your credits' },
  { id: 'kokoro', label: 'Kokoro · fastest' },
  { id: 'pocket', label: 'Pocket TTS' },
  { id: 'qwen3', label: 'Qwen3-TTS' }
]

const size = (bytes: number): string => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`)

function CharacterAvatar({ assetId, name }: { assetId?: string; name: string }): React.JSX.Element {
  const asset = useDoc('assets', assetId)
  const nsfw = useAssetIdNsfw(assetId)
  return <Avatar src={asset ? fileUrl(asset.path) : undefined} name={name} size={22} blur={nsfw.blur} />
}

/** Voices this PC doesn't have yet: one click installs the engine and switches the call to it. */
function Offers({ offers, busy, onAdd }: { offers: VoiceChatEngineOffer[]; busy: boolean; onAdd: (e: VoiceChatEngineOffer) => void }): React.JSX.Element | null {
  if (!offers.length) return null
  return (
    <div className="pb-1">
      <div className="px-2 pt-2 pb-1 text-[10.5px] font-semibold tracking-wide text-fg-3 uppercase">More voices · not installed yet</div>
      {offers.map((e) => (
        <div key={e.id} className="flex items-center gap-2.5 rounded-xl px-2 py-1.5">
          <span className="grid size-[22px] shrink-0 place-items-center rounded-full bg-white/[0.06] text-fg-3 [&>svg]:size-3">
            <Download />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[12.5px] font-medium text-fg-2">{e.name}</span>
            <span className="block truncate text-[11px] text-fg-3" title={e.hint}>
              {e.hint}
            </span>
          </span>
          <Button size="sm" disabled={busy} onClick={() => onAdd(e)} title={`Install ${e.name} (about ${size(e.downloadBytes)}) and speak with it — the call pauses while it installs`}>
            Get · {size(e.downloadBytes)}
          </Button>
        </div>
      ))}
    </div>
  )
}

export function VoiceChatVoicePicker(): React.JSX.Element | null {
  const voice = useVoiceChat((s) => s.voice)
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [list, setList] = useState<{ options: VoiceChatVoiceOption[]; current?: string; eleven?: VoiceChatElevenModels; engines?: VoiceChatEngineOffer[] }>()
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

  // Local engines that aren't on this PC yet (a search looks through voices, not these). With no real-time voice
  // installed they lead the list — Kokoro is what the person opening this is looking for — else they close it.
  const offers = q.trim() ? [] : (list?.engines ?? []).filter((e) => !e.installed)
  const offersFirst = offers.some((e) => e.id === 'kokoro') && !(list?.engines ?? []).some((e) => e.installed && e.id === 'pocket')

  if (!voice) return null

  /** Install an engine and speak with it: the call ends while the voice engine installs, then starts again. */
  const add = (e: VoiceChatEngineOffer): void => {
    setOpen(false)
    setQ('')
    void useVoiceChat
      .getState()
      .addVoice(e.id)
      .then(
        () => toast.success(`${e.name} is installed`, 'Voice chat speaks with it now.'),
        (err) => toast.error(`Couldn't install ${e.name}`, errorText(err))
      )
  }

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
          {voice.tags && <span className="text-fg-3">· tags</span>}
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
          {list && offersFirst && <Offers offers={offers} busy={!!busy} onAdd={add} />}
          {!list ? (
            <div className="grid h-24 place-items-center">
              <Loader className="size-5" />
            </div>
          ) : !groups.length && !offers.length ? (
            <p className="px-3 py-6 text-center text-[12px] text-fg-3">{q ? `No voice matches “${q}”.` : 'No voice can talk in real time yet — add Kokoro, Pocket TTS or Qwen3-TTS in Generate → Voice, or connect ElevenLabs.'}</p>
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
          {list && !offersFirst && <Offers offers={offers} busy={!!busy} onAdd={add} />}
        </div>
        {/* ElevenLabs voices speak with one model; v4 Turbo answers fastest and performs audio tags. */}
        {list?.eleven && list.eleven.models.length > 0 && (
          <div className="flex items-center gap-2 border-t border-line px-3.5 py-2.5">
            <span className="label-caps shrink-0">ElevenLabs model</span>
            <Select
              size="sm"
              align="end"
              value={list.eleven.model}
              onChange={(m) => {
                setList((l) => (l?.eleven ? { ...l, eleven: { ...l.eleven, model: m } } : l))
                void useVoiceChat
                  .getState()
                  .setElevenModel(m)
                  .catch((err) => toast.error("Couldn't switch the model", errorText(err)))
              }}
              options={list.eleven.models.map((m) => ({ value: m.value, label: m.label, hint: m.hint }))}
              className="min-w-0 flex-1"
            />
          </div>
        )}
      </div>
    </Popover>
  )
}
