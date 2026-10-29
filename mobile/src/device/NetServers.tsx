// This phone → Your network: model servers the phone uses directly (a Raspberry Pi running llama.cpp, another PC).
// They show up in every model picker as their own connectors and work without a Stitch PC (`net-llm.ts`).
import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Network, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { Button, IconButton } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { StatusDot } from '@/components/ui/misc'
import { ease, rise } from '@/lib/motion'
import { toast } from '@/stores/toast'
import { addServer, refreshServer, removeServer, useNetServers } from './net-llm'

export function NetServers(): React.JSX.Element {
  const servers = useNetServers((s) => s.servers)
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [address, setAddress] = useState('')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const add = async (): Promise<void> => {
    setBusy(true)
    setError(undefined)
    try {
      const s = await addServer(name, address, key || undefined)
      toast.success(`${s.name} added`, `${s.models?.length ?? 0} model${s.models?.length === 1 ? '' : 's'} — pick them in any model picker.`)
      setAdding(false)
      setName('')
      setAddress('')
      setKey('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <motion.div variants={rise} className="glass hairline space-y-3 rounded-2xl p-3.5">
      <div className="flex items-center gap-2">
        <span className="clay-pressed glow-accent grid size-7 place-items-center rounded-lg [&>svg]:size-3.5">
          <Network />
        </span>
        <span className="flex-1 text-[13.5px] font-semibold">Your network</span>
        {!adding && (
          <Button size="sm" variant="ghost" icon={<Plus className="size-3.5" />} onClick={() => setAdding(true)}>
            Add
          </Button>
        )}
      </div>
      <div className="text-[11.5px] leading-snug text-fg-3">Models on another device this phone can reach — a Raspberry Pi running llama.cpp, another PC — over Wi-Fi or Tailscale. They work without your Stitch PC.</div>
      {servers.map((s) => (
        <div key={s.id} className="milled flex items-center gap-2.5 rounded-xl px-3 py-2.5">
          <StatusDot state={s.error ? 'offline' : 'online'} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-semibold">{s.name}</div>
            <div className="truncate text-[11px] text-fg-3">{s.error ?? `${s.models?.map((m) => m.name).join(', ') || 'No models'} · ${s.url.replace(/^https?:\/\//, '')}`}</div>
          </div>
          <IconButton label={`Check ${s.name} again`} size="sm" onClick={() => void refreshServer(s.id)}>
            <RefreshCw className="size-3.5" />
          </IconButton>
          <IconButton label={`Remove ${s.name}`} size="sm" onClick={() => void removeServer(s.id)}>
            <Trash2 className="size-3.5" />
          </IconButton>
        </div>
      ))}
      <AnimatePresence initial={false}>
        {adding && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1, transitionEnd: { overflow: 'visible' } }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.3, ease }} className="space-y-2.5 overflow-hidden">
            <div>
              <div className="label-caps mb-1.5">Address</div>
              <Input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="192.168.1.46:8080 or 100.107.110.78:8080" inputMode="url" autoCapitalize="off" autoCorrect="off" className="font-mono" />
            </div>
            <div>
              <div className="label-caps mb-1.5">Name</div>
              <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Raspberry Pi" />
            </div>
            <div>
              <div className="label-caps mb-1.5">Key (if it asks for one)</div>
              <Input value={key} onChange={(e) => setKey(e.target.value)} type="password" placeholder="Optional" autoCapitalize="off" autoCorrect="off" />
            </div>
            {error && <div className="rounded-xl border border-danger/25 bg-danger/10 px-3 py-2 text-[11.5px] text-danger">{error}</div>}
            <div className="flex gap-2">
              <Button variant="primary" loading={busy} disabled={!address.trim()} onClick={() => void add()} className="flex-1">
                Add and check
              </Button>
              <Button variant="ghost" onClick={() => setAdding(false)}>
                Cancel
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}
