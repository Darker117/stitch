// R1 mode's screen: the R1 screens (`@/r1/app`) on the app's backend (`backend.ts`), scaled from their 240 px layout to
// the R1's screen, with what only the app has in Settings: the models on this R1, who answers, the PC, the full app.
import { useEffect, useState } from 'react'
import { R1App, r1Slots } from '@/r1/app'
import { installDevice, readPref, writePref } from '@/r1/device'
import { useR1Status } from '@/r1/backend'
import '@/r1/r1.css'
import { useLink } from '@mobile/bridge/connection'
import { catalogFor, cancelDownload, downloadModel, isReady, sizeText, useDevice } from '@mobile/device/store'
import { useNetServers, NET_PREFIX } from '@mobile/device/net-llm'
import { installR1Backend, lightModel, type R1Answers } from './backend'
import { openFullApp, useR1Mode } from './mode'

/** The models an R1 runs well: LFM3-Omni (hears, sees, speaks) and the lighter LFM3 1.7B. */
const R1_MODELS = ['lfm3-omni-2b-gguf', 'lfm3-1.7b-gguf']

function ModelRow({ id }: { id: string }): React.JSX.Element | null {
  const m = catalogFor('text', true).find((x) => x.id === id)
  const status = useDevice((s) => s.status[id])
  const dl = useDevice((s) => s.downloads[id])
  if (!m) return null
  const ready = !!status && isReady(m)
  const busy = dl?.state === 'downloading'
  const pct = busy && dl.totalBytes ? Math.round((dl.receivedBytes / dl.totalBytes) * 100) : 0
  const size = m.files.reduce((s, f) => s + (f.size ?? 0), 0)
  return (
    <button className={`r1-row small${ready ? ' now' : ''}`} onClick={() => (ready ? undefined : busy ? void cancelDownload(m) : void downloadModel(m))}>
      <span className="r1-row-text">
        <b>{m.name}</b>
        <em>{ready ? 'On this R1' : busy ? `Downloading ${pct}% · tap to stop` : dl?.state === 'error' ? `Didn’t finish — tap to try again (${dl.error ?? ''})` : `Tap to get it · ${sizeText(size)}`}</em>
      </span>
    </button>
  )
}

function NativeRows(): React.JSX.Element {
  const pairing = useLink((s) => s.pairing)
  const state = useR1Status((s) => s.state)
  const servers = useNetServers((s) => s.servers)
  const [answers, setAnswers] = useState<R1Answers>(() => readPref<R1Answers>('answers', 'auto'))
  const pick = (a: R1Answers): void => {
    writePref('answers', a)
    setAnswers(a)
  }
  const light = lightModel()
  const choices: { value: R1Answers; label: string; hint: string }[] = [
    { value: 'auto', label: 'Automatic', hint: pairing ? `Your PC when it’s there, else ${light?.name ?? 'this R1'}` : light?.name ?? 'Get a model below' },
    ...(pairing ? [{ value: 'pc' as R1Answers, label: pairing.pcName, hint: 'Your PC’s models and every tool' }] : []),
    ...servers.map((s) => ({ value: `${NET_PREFIX}${s.id}` as R1Answers, label: s.name, hint: s.error ? 'Can’t reach it' : s.models?.[0]?.id ?? 'On your network' })),
    { value: 'phone', label: 'This R1', hint: 'Its own model — works anywhere, slower' }
  ]
  return (
    <>
      <div className="r1-label">Answers from</div>
      {choices.map((c) => (
        <button key={c.value} className={`r1-row small${answers === c.value ? ' now' : ''}`} onClick={() => pick(c.value)}>
          <span className="r1-row-text">
            <b>{c.label}</b>
            <em>{c.hint}</em>
          </span>
        </button>
      ))}
      <div className="r1-label">On this R1</div>
      {R1_MODELS.map((id) => (
        <ModelRow key={id} id={id} />
      ))}
      <div className="r1-label">Your PC</div>
      {pairing ? (
        <div className="r1-note">{state === 'ready' ? `Connected to ${pairing.pcName}.` : `Paired with ${pairing.pcName} — it’s away, so this R1 answers itself.`}</div>
      ) : (
        <button className="r1-row small" onClick={() => useR1Mode.setState({ pairing: true })}>
          <span className="r1-row-text">
            <b>Pair with a PC</b>
            <em>Scan its code — Settings → Phone on the PC</em>
          </span>
        </button>
      )}
      <button className="r1-row small" onClick={openFullApp}>
        <span className="r1-row-text">
          <b>Open the full app</b>
          <em>Models, network servers, everything else</em>
        </span>
      </button>
    </>
  )
}

/** The 240 px layout, scaled to the screen it's on (the R1 under Android: 480 × 640 px). */
function useScale(): void {
  useEffect(() => {
    const root = document.documentElement
    root.classList.add('r1-page')
    const fit = (): void => {
      root.style.setProperty('zoom', String(Math.max(1, window.innerWidth / 240)))
    }
    fit()
    window.addEventListener('resize', fit)
    return () => {
      window.removeEventListener('resize', fit)
      root.style.removeProperty('zoom')
      root.classList.remove('r1-page')
    }
  }, [])
}

let installed = false

export default function R1Native(): React.JSX.Element {
  if (!installed) {
    installed = true
    installR1Backend()
    installDevice()
    r1Slots.settings = NativeRows
  }
  useScale()
  return (
    <div className="r1-native" style={{ position: 'fixed', inset: 0, background: '#07060b' }}>
      <R1App />
    </div>
  )
}
