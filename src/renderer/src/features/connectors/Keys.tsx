// Connectors → Keys: every key Stitch holds, in one place, so anything in the app that needs one uses the same —
// the Hugging Face token (gated downloads, Pocket TTS cloning, VoiceStudio), the Civitai key, the translators'
// (DeepL, Microsoft — VoiceStudio's dubs) and, below, the AI providers' keys their connectors hold (VoiceStudio's
// providers use them too). Keys never leave this PC except to the service they're for (`@shared/keys`, `services/keys.ts`).
import { useCallback, useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Check, ExternalLink, KeyRound, Link2, Pencil, Unplug } from 'lucide-react'
import { SERVICE_KEYS, type ServiceKeyDef, type ServiceKeyStatus } from '@shared/keys'
import type { Connector } from '@shared/types'
import { errorText, invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { rise, spring, stagger } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge, Field } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { useCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { HfMark, HfTokenDialog, useHfStatus } from '@/features/models/install'
import { CivitaiKeyDialog, CivitaiMark } from '@/features/models/parts'
import { useCivitai } from '@/features/models/store'
import { catalogFor, Mono } from './catalog'

function useServiceKeys(): { list: ServiceKeyStatus[] | null; reload: () => void } {
  const [list, setList] = useState<ServiceKeyStatus[] | null>(null)
  const reload = useCallback(() => {
    void invoke('keys:status')
      .then(setList)
      .catch(() => setList([]))
  }, [])
  useEffect(reload, [reload])
  return { list, reload }
}

function KeyRow({ mark, name, uses, saved, detail, action, onClick }: { mark: React.ReactNode; name: string; uses: string; saved: boolean; detail?: string; action: string; onClick: () => void }): React.JSX.Element {
  return (
    <motion.div variants={rise} className="glass hairline flex items-center gap-3.5 rounded-2xl px-4 py-3 max-md:gap-3 max-md:px-3.5">
      {mark}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="text-[13.5px] font-semibold">{name}</span>
          {saved ? (
            <Badge tone="success">
              <Check className="size-2.5" /> Saved
            </Badge>
          ) : (
            <Badge>Not set</Badge>
          )}
        </div>
        <div className="mt-0.5 truncate text-[12px] text-fg-3 max-md:whitespace-normal">{detail ? `${detail} · ${uses}` : uses}</div>
      </div>
      <Button size="sm" variant={saved ? 'secondary' : 'primary'} icon={saved ? <Pencil className="size-3.5" /> : <KeyRound className="size-3.5" />} onClick={onClick} className="max-md:h-9">
        {action}
      </Button>
    </motion.div>
  )
}

export function KeysTab({ onEditConnector }: { onEditConnector: (c: Connector) => void }): React.JSX.Element {
  const hf = useHfStatus()
  const civitai = useCivitai((s) => s.status)
  const loadCivitai = useCivitai((s) => s.loadStatus)
  const { list, reload } = useServiceKeys()
  const [hfOpen, setHfOpen] = useState(false)
  const [editing, setEditing] = useState<ServiceKeyDef | null>(null)
  const connectors = useCollection('connectors').filter((c) => 'hasKey' in c && c.hasKey)
  useEffect(() => {
    void loadCivitai()
  }, [loadCivitai])

  return (
    <div className="space-y-8">
      <section>
        <p className="mb-3 max-w-2xl text-[12.5px] leading-relaxed text-fg-3">
          One place for every key Stitch holds — anything in the app that needs one uses it from here, VoiceStudio included (it never asks for its own). Keys are encrypted with your Windows account and only ever sent to the service they’re for.
        </p>
        <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="space-y-2.5" data-agent-block="credentials">
          <KeyRow
            mark={<HfMark size={38} />}
            name="Hugging Face"
            uses="Gated model downloads, Pocket TTS cloning, VoiceStudio’s gated models (pyannote…)"
            saved={!!hf.status?.hasToken}
            detail={hf.status?.username ? `Signed in as ${hf.status.username}` : undefined}
            action={hf.status?.hasToken ? 'Change' : 'Add token'}
            onClick={() => setHfOpen(true)}
          />
          <KeyRow
            mark={<CivitaiMark size={38} />}
            name="Civitai"
            uses="Searching and downloading checkpoints and LoRAs"
            saved={!!civitai?.hasKey}
            detail={civitai?.username ? `Signed in as ${civitai.username}` : undefined}
            action={civitai?.hasKey ? 'Change' : 'Add key'}
            onClick={() => useCivitai.getState().setKeyDialog(true)}
          />
          {SERVICE_KEYS.map((d) => {
            const st = list?.find((x) => x.id === d.id)
            return <KeyRow key={d.id} mark={<Mono entry={d} size={38} />} name={d.name} uses={d.uses} saved={!!st?.hasKey} detail={st?.baseUrl ? st.baseUrl : undefined} action={st?.hasKey ? 'Change' : 'Add key'} onClick={() => setEditing(d)} />
          })}
        </motion.div>
      </section>

      <section>
        <div className="mb-3 flex items-center gap-2 text-[14px] font-semibold tracking-tight uppercase">
          <span className="grid size-5 place-items-center rounded-full bg-grad text-white">
            <KeyRound className="size-3" strokeWidth={2.5} />
          </span>
          AI provider keys
        </div>
        <p className="mb-3 max-w-2xl text-[12.5px] leading-relaxed text-fg-3">Kept by each provider’s connector — chats, stories and agents use them, and VoiceStudio’s providers of the same service (OpenAI, OpenRouter, Gemini, Groq, Mistral…) do too.</p>
        {connectors.length ? (
          <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="space-y-2.5">
            {connectors.map((c) => {
              const entry = catalogFor(c)
              return (
                <KeyRow
                  key={c.id}
                  mark={entry ? <Mono entry={entry} size={38} /> : <Mono entry={{ mono: c.name.slice(0, 2), hue: ['#6d65b8', '#312b47'] }} size={38} />}
                  name={c.name}
                  uses={c.category === 'llm' ? 'Text models: chats, stories, agents, VoiceStudio' : 'Voices'}
                  saved
                  action="Change"
                  onClick={() => onEditConnector(c)}
                />
              )
            })}
          </motion.div>
        ) : (
          <div className="glass hairline rounded-2xl px-4 py-3.5 text-[12.5px] text-fg-3">No connector with a key yet — connect OpenAI, Anthropic, OpenRouter, Gemini or ElevenLabs under Explore.</div>
        )}
      </section>

      <HfTokenDialog
        open={hfOpen}
        onOpenChange={(o) => {
          setHfOpen(o)
          if (!o) hf.reload()
        }}
      />
      <CivitaiKeyDialog />
      <ServiceKeyDialog
        def={editing}
        status={list?.find((x) => x.id === editing?.id)}
        onClose={() => {
          setEditing(null)
          reload()
        }}
      />
    </div>
  )
}

function ServiceKeyDialog({ def, status, onClose }: { def: ServiceKeyDef | null; status?: ServiceKeyStatus; onClose: () => void }): React.JSX.Element {
  const [key, setKey] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null)
  useEffect(() => {
    if (def) {
      setKey('')
      setBaseUrl(status?.baseUrl ?? '')
      setResult(null)
    }
  }, [def, status?.baseUrl])
  const save = async (value: string | null): Promise<void> => {
    if (!def) return
    setBusy(true)
    setResult(null)
    try {
      const r = await invoke('keys:set', def.id, value, value === null ? undefined : baseUrl)
      setResult(r)
      if (r.ok) {
        toast.success(value === null ? `${def.name} key removed` : `${def.name} key saved`, r.message)
        setTimeout(onClose, 650)
      }
    } catch (err) {
      setResult({ ok: false, message: errorText(err) })
    } finally {
      setBusy(false)
    }
  }
  const changedUrl = (status?.baseUrl ?? '') !== baseUrl.trim()
  return (
    <Dialog
      open={!!def}
      onOpenChange={(o) => !o && onClose()}
      width={480}
      title={
        def && (
          <span className="flex items-center gap-2.5">
            <Mono entry={def} size={26} /> {def.name}
          </span>
        )
      }
      footer={
        def && (
          <>
            <Button variant="ghost" size="sm" icon={<ExternalLink className="size-3.5" />} onClick={() => void invoke('sys:openExternal', def.docs)}>
              Get a key
            </Button>
            {status?.hasKey && (
              <Button variant="ghost" size="sm" icon={<Unplug className="size-3.5" />} disabled={busy} onClick={() => void save(null)}>
                Remove
              </Button>
            )}
            <div className="flex-1" />
            <Button variant="primary" loading={busy} disabled={!key.trim() && !(status?.hasKey && changedUrl)} icon={<Link2 className="size-3.5" />} onClick={() => void save(key.trim() || '')}>
              {key.trim() ? 'Save & test' : 'Save'}
            </Button>
          </>
        )
      }
    >
      {def && (
        <div className="space-y-4 p-5" data-agent-block="credentials">
          <p className="text-[12.5px] leading-relaxed text-fg-2">
            {def.blurb} Used for: {def.uses.toLowerCase()}.
          </p>
          {status?.hasKey && (
            <div className="flex items-center gap-2 rounded-xl border border-success/25 bg-success/10 px-3 py-2 text-[12px] text-success">
              <Check className="size-3.5" /> A key is saved
            </div>
          )}
          <Field label={def.keyLabel} help="Stored encrypted with your Windows account; only ever sent to this service.">
            <Input type="password" autoFocus icon={<KeyRound />} value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && key.trim() && void save(key.trim())} placeholder={status?.hasKey ? 'Paste a new key to replace it' : def.placeholder} />
          </Field>
          <Field label="Endpoint (optional)" help={def.baseUrlHelp}>
            <Input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder={def.defaultBaseUrl || 'Automatic'} />
          </Field>
          <AnimatePresence>
            {result && (
              <motion.div
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={spring}
                className={cn('rounded-xl border p-3 text-[12px]', result.ok ? 'border-success/25 bg-success/10 text-success' : 'border-danger/25 bg-danger/10 text-danger')}
              >
                {result.message}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}
    </Dialog>
  )
}
