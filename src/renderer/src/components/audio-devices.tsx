// Microphone + speaker pickers (lib/audio-devices.ts) — Settings → Sound, the Voice studio and voice mode.
// `AudioDeviceFields` is the full form; `AudioDeviceButton` opens it from a small button (voice mode).
import { useEffect, useRef, useState } from 'react'
import { Mic, Settings2, Speaker, Volume2 } from 'lucide-react'
import { errorText } from '@/lib/api'
import { cn } from '@/lib/utils'
import { micStream, refreshAudioDevices, revealAudioDevices, setAudioInput, setAudioOutput, testSpeaker, useAudioDevices } from '@/lib/audio-devices'
import { Button, IconButton } from '@/components/ui/button'
import { Field } from '@/components/ui/misc'
import { Popover, Select, type SelectOption } from '@/components/ui/overlay'
import { toast } from '@/stores/toast'

const DEFAULT = 'default'

function options(list: MediaDeviceInfo[], chosen: string, noun: string): SelectOption[] {
  const out: SelectOption[] = [{ value: DEFAULT, label: 'System default' }, ...list.map((d, i) => ({ value: d.deviceId, label: d.label || `${noun} ${i + 1}` }))]
  if (chosen && !list.some((d) => d.deviceId === chosen)) out.push({ value: chosen, label: 'Not connected — using the default', disabled: true })
  return out
}

/** Live input level of the chosen microphone while mounted. */
function MicMeter({ deviceId }: { deviceId: string }): React.JSX.Element {
  const bar = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string>()
  useEffect(() => {
    let stream: MediaStream | null = null
    let ctx: AudioContext | null = null
    let raf = 0
    let alive = true
    void micStream({ echoCancellation: true, noiseSuppression: true }, deviceId)
      .then((s) => {
        if (!alive) {
          for (const t of s.getTracks()) t.stop()
          return
        }
        stream = s
        ctx = new AudioContext()
        const an = ctx.createAnalyser()
        an.fftSize = 512
        ctx.createMediaStreamSource(s).connect(an)
        const data = new Float32Array(an.fftSize)
        let level = 0
        const frame = (): void => {
          raf = requestAnimationFrame(frame)
          an.getFloatTimeDomainData(data)
          let peak = 0
          for (const v of data) peak = Math.max(peak, Math.abs(v))
          level += (Math.min(1, peak * 2.4) - level) * (peak * 2.4 > level ? 0.5 : 0.08)
          if (bar.current) bar.current.style.transform = `scaleX(${Math.max(0.02, level)})`
        }
        frame()
      })
      .catch((err) => setError(errorText(err)))
    return () => {
      alive = false
      cancelAnimationFrame(raf)
      for (const t of stream?.getTracks() ?? []) t.stop()
      void ctx?.close()
    }
  }, [deviceId])
  if (error) return <div className="text-[11.5px] text-danger">{error}</div>
  return (
    <div className="milled h-2 overflow-hidden rounded-full" aria-label="Microphone level">
      <div ref={bar} className="h-full origin-left rounded-full bg-grad shadow-[0_0_12px_var(--accent)]" style={{ transform: 'scaleX(0.02)' }} />
    </div>
  )
}

export function AudioDeviceFields({ className, compact }: { className?: string; compact?: boolean }): React.JSX.Element {
  const { input, output, inputs, outputs, named, canPickOutput } = useAudioDevices()
  const [listening, setListening] = useState(false)
  const [testing, setTesting] = useState(false)
  useEffect(() => {
    void refreshAudioDevices()
  }, [])

  const reveal = (): void =>
    void revealAudioDevices().catch((err) => toast.error('No microphone access', errorText(err).includes('Permission') || errorText(err).includes('NotAllowed') ? 'Allow Stitch to use the microphone, then try again.' : errorText(err)))

  const test = async (): Promise<void> => {
    setTesting(true)
    try {
      await testSpeaker()
    } catch (err) {
      toast.error('Couldn’t play the test sound', errorText(err))
    } finally {
      setTesting(false)
    }
  }

  return (
    <div className={cn('flex flex-col', compact ? 'gap-3.5' : 'gap-5', className)}>
      <Field
        label={
          <span className="flex items-center gap-1.5">
            <Mic className="size-3.5" /> Microphone
          </span>
        }
        action={
          <Button size="xs" variant="ghost" onClick={() => setListening((v) => !v)}>
            {listening ? 'Stop test' : 'Test'}
          </Button>
        }
        help={
          !named ? (
            <button className="text-accent hover:brightness-125" onClick={reveal}>
              Show device names (asks for microphone access)
            </button>
          ) : undefined
        }
      >
        <Select value={input || DEFAULT} onChange={(v) => setAudioInput(v === DEFAULT ? '' : v)} options={options(inputs, input, 'Microphone')} size={compact ? 'sm' : 'md'} />
        {listening && <MicMeter deviceId={input} />}
      </Field>

      <Field
        label={
          <span className="flex items-center gap-1.5">
            <Speaker className="size-3.5" /> Speaker
          </span>
        }
        action={
          <Button size="xs" variant="ghost" icon={<Volume2 className="size-3" />} loading={testing} onClick={() => void test()}>
            Test
          </Button>
        }
        help={
          !canPickOutput || !outputs.length
            ? 'This device plays through whatever it’s using right now — its speaker, headphones or Bluetooth. Switch it in the system’s sound settings.'
            : undefined
        }
      >
        {canPickOutput && outputs.length > 0 && <Select value={output || DEFAULT} onChange={(v) => setAudioOutput(v === DEFAULT ? '' : v)} options={options(outputs, output, 'Speaker')} size={compact ? 'sm' : 'md'} />}
      </Field>
    </div>
  )
}

/** A small button that opens the microphone + speaker pickers (voice mode). */
export function AudioDeviceButton({ className, side = 'bottom', align = 'end' }: { className?: string; side?: 'top' | 'bottom'; align?: 'start' | 'center' | 'end' }): React.JSX.Element {
  return (
    <Popover
      side={side}
      align={align}
      className="w-[320px] max-w-[calc(100vw-24px)] p-4"
      trigger={
        <IconButton label="Microphone and speaker" size="lg" className={cn('rounded-xl', className)}>
          <Settings2 className="size-4.5" />
        </IconButton>
      }
    >
      <div className="mb-3 label-caps text-fg-3">Microphone & speaker</div>
      <AudioDeviceFields compact />
    </Popover>
  )
}

/** "Mic & speaker" chip that opens the pickers (the Voice studio's header). */
export function AudioDeviceChip({ className }: { className?: string }): React.JSX.Element {
  const { input, inputs } = useAudioDevices()
  // Its label names the chosen microphone: list them (the app no longer lists devices at start).
  useEffect(() => {
    void refreshAudioDevices()
  }, [])
  const name = input ? inputs.find((d) => d.deviceId === input)?.label : undefined
  return (
    <Popover
      align="end"
      className="w-[320px] max-w-[calc(100vw-24px)] p-4"
      trigger={
        <Button size="sm" variant="secondary" icon={<Mic className="size-3.5" />} className={cn('max-w-[240px]', className)} title="Microphone and speaker">
          <span className="truncate">{name ?? 'Mic & speaker'}</span>
        </Button>
      }
    >
      <div className="mb-3 label-caps text-fg-3">Microphone & speaker</div>
      <AudioDeviceFields compact />
    </Popover>
  )
}
