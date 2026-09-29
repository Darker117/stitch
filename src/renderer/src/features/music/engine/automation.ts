// Smart model management for music (Settings → Automations → Music studio, and the switch on Create): when on,
// music generation plans like the other "create with AI" buttons (`lib/flows.ts`: which text / image / music models
// run where, making room first). Off (the default): a pass-through run — the default text model, renders straight
// to the queue, no plan, no unloading, no pins. Both modes share one code path.
import { automationOf, type FlowRequest } from '@shared/flows'
import { passthroughRun, startFlow, type FlowRun } from '@/lib/flows'
import { useSettings } from '@/stores/settings'

export function musicAutomationOn(): boolean {
  return automationOf(useSettings.getState().settings).music
}

/** A flow for a music step: planned when smart model management is on, else a run that changes nothing. */
export function startMusicFlow(req: FlowRequest, opts: { background?: boolean } = {}): Promise<FlowRun> {
  return musicAutomationOn() ? startFlow(req, opts) : Promise.resolve(passthroughRun())
}

export function useMusicAutomation(): [boolean, (on: boolean) => void] {
  const on = useSettings((s) => automationOf(s.settings).music)
  return [on, (v) => void useSettings.getState().update({ automation: { music: v } })]
}
