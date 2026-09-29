// The text model the DAW's AI parts use (Studio Agent, Create plugin): the user's last pick in the studio,
// else the app's default. Remembered per machine.
import { useState } from 'react'
import type { LlmConnector } from '@shared/types'
import { defaultLlm, type LlmChoice } from '@/lib/llm'
import { db } from '@/stores/db'

const KEY = 'stitch.daw.llm'

function saved(): LlmChoice | undefined {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as LlmChoice | null
    if (!v?.connectorId || !v.model) return undefined
    const c = db.get('connectors', v.connectorId) as LlmConnector | undefined
    // Connectors not loaded yet: trust the saved pick; a removed / disabled one falls back to the default.
    if (db.all('connectors').length && (!c || !c.enabled)) return undefined
    return v
  } catch {
    return undefined
  }
}

export function dawLlm(): LlmChoice | undefined {
  return saved() ?? defaultLlm()
}

export function useDawLlm(): [LlmChoice | undefined, (c: LlmChoice) => void] {
  const [v, setV] = useState<LlmChoice | undefined>(() => dawLlm())
  return [
    v ?? dawLlm(),
    (c) => {
      setV(c)
      try {
        localStorage.setItem(KEY, JSON.stringify(c))
      } catch {
        /* per-machine nicety */
      }
    }
  ]
}
