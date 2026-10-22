// /strata — Strata's own app (its chat, the live Monitor of the model and the hardware, About) inside Stitch: its page
// on 127.0.0.1 in a sandboxed frame (main lets this window's frames show only Strata's origin besides ComfyUI's and
// VoiceStudio's — `services/strata isStrataOrigin`). Not running: Start, and the load step by step.
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { ArrowLeft, Layers, Play, RefreshCw, Settings2 } from 'lucide-react'
import { errorText, invoke } from '@/lib/api'
import { Button, IconButton } from '@/components/ui/button'
import { Badge, EmptyState, StatusDot } from '@/components/ui/misc'
import { StrataLoadSteps } from '@/components/shell/strata-loading'
import { useStrata } from '@/stores/strata'
import { toast } from '@/stores/toast'
import { isPhone } from '@/lib/platform'

export function StrataPage(): React.JSX.Element {
  const s = useStrata(true)
  const navigate = useNavigate()
  const [frameKey, setFrameKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const running = s?.state === 'running' && !!s.port
  const loading = !!s?.load || s?.state === 'starting'
  const title = s?.modelId ? s.models.find((m) => m.id === s.modelId)?.title : s?.modelName

  const start = async (): Promise<void> => {
    setBusy(true)
    try {
      await invoke('strata:start')
    } catch (err) {
      toast.error('Strata', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        <IconButton label="Back" variant="ghost" onClick={() => navigate(-1)}>
          <ArrowLeft className="size-4" />
        </IconButton>
        <div className="grid size-7 place-items-center rounded-lg bg-grad text-white">
          <Layers className="size-3.5" />
        </div>
        <span className="text-[13px] font-semibold">Strata</span>
        <StatusDot state={loading ? 'busy' : running ? (s?.loaded === false ? 'offline' : 'online') : 'offline'} />
        {title && <span className="min-w-0 truncate text-[12px] text-fg-2">{title}</span>}
        {running && s?.loaded === false && <Badge tone="outline">model unloaded — it loads with the next request</Badge>}
        <div className="ml-auto flex items-center gap-1.5">
          {running && (
            <IconButton label="Reload Strata’s page" variant="ghost" onClick={() => setFrameKey((k) => k + 1)}>
              <RefreshCw className="size-3.5" />
            </IconButton>
          )}
          <Button size="sm" variant="ghost" icon={<Settings2 className="size-3.5" />} onClick={() => navigate('/settings?tab=engine&part=strata')}>
            Settings
          </Button>
        </div>
      </div>
      {isPhone ? (
        <div className="grid flex-1 place-items-center p-6">
          <EmptyState icon={<Layers />} title="On the PC" body="Strata’s own app opens inside Stitch on the PC." />
        </div>
      ) : running ? (
        <div className="relative min-h-0 flex-1 overflow-hidden">
          <iframe
            key={`${s?.port}-${frameKey}`}
            title="Strata"
            src={`http://127.0.0.1:${s?.port}/`}
            className="absolute inset-0 size-full border-0 bg-[#111]"
            sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-modals"
            allow="clipboard-write"
            referrerPolicy="no-referrer"
          />
        </div>
      ) : (
        <div className="grid flex-1 place-items-center p-6">
          <div className="glass hairline w-full max-w-[460px] space-y-4 rounded-2xl p-5">
            <div className="text-[14px] font-semibold">{loading ? 'Strata is loading' : s?.dir ? 'Strata isn’t running' : 'Strata isn’t set up'}</div>
            {s?.load ? (
              <div className="milled rounded-xl p-3.5">
                <StrataLoadSteps load={s.load} />
              </div>
            ) : (
              <p className="text-[12.5px] leading-relaxed text-fg-2">{s?.dir ? 'Start it to open its chat and its live monitor here.' : 'Install it — or point Stitch at your Strata folder — in Settings → Text engine → Strata.'}</p>
            )}
            {!loading && (
              <div className="flex gap-2">
                {s?.dir && s.models.some((m) => m.ready) && (
                  <Button variant="primary" loading={busy} icon={<Play className="size-3" />} onClick={() => void start()}>
                    Start
                  </Button>
                )}
                <Button icon={<Settings2 className="size-3.5" />} onClick={() => navigate('/settings?tab=engine&part=strata')}>
                  Strata settings
                </Button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
