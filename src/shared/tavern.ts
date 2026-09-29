// Tavern-card helpers shared by main (services/chub) and the story engine: SillyTavern-style macros and presets.
import type { AdventureSettings } from './types'
import type { ChubPreset } from './chub'
import { SAMPLER_KEYS, type LlmSamplers } from './llm-params'

/** `{{char}}` / `<BOT>` → the character's name (imports resolve it; the card keeps the macro for export). */
export function fillChar(text: string, name: string): string {
  if (!text) return text
  return text
    .replace(/\{\{\/\/[\s\S]*?\}\}/g, '')
    .replace(/\{\{(noop|trim)\}\}/gi, '')
    .replace(/\{\{char(IfNotGroup)?\}\}/gi, name)
    .replace(/<BOT>/gi, name)
    .replace(/<USER>/gi, '{{user}}')
}

/** `{{user}}` → the player's name (at adventure start and in every context the story engine builds). */
export function fillUser(text: string, name: string): string {
  if (!text || !/\{\{user\}\}|<user>/i.test(text)) return text
  const who = name.trim() || 'you'
  return text.replace(/\{\{user\}\}/gi, who).replace(/<USER>/gi, who)
}

/** The story model settings a preset sets (temperature / top P / top K, the other samplers, lengths). */
export function presetSettings(p: ChubPreset & { responseLength?: number; contextLength?: number }): Partial<AdventureSettings> {
  const out: Partial<AdventureSettings> = {}
  const v = (k: string): number | undefined => (typeof p.params[k] === 'number' ? (p.params[k] as number) : undefined)
  if (v('temperature') !== undefined) out.temperature = v('temperature')
  if (v('topP') !== undefined) out.topP = v('topP')
  if (v('topK') !== undefined) out.topK = v('topK')
  const samplers: LlmSamplers = {}
  for (const k of SAMPLER_KEYS) if (v(k) !== undefined) samplers[k] = v(k)
  if (Object.keys(samplers).length) out.samplers = samplers
  if (p.responseLength) out.responseLength = Math.max(32, Math.min(1024, Math.round(p.responseLength)))
  if (p.contextLength) out.contextLength = Math.max(1024, Math.round(p.contextLength))
  return out
}
