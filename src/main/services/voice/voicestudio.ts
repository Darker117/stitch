// VoiceStudio's voices as a Stitch voice provider: its voice profiles are the voices, speech goes through its
// OpenAI-compatible route (the engine VoiceStudio has active unless a model is given). It starts when needed.
import type { VoiceInfo } from '@shared/ipc'
import { voiceStudioSpeak, voiceStudioState, voiceStudioVoices } from '../voicestudio'
import type { SynthArgs, SynthOut, VoiceProvider } from './common'

export const voicestudioProvider: VoiceProvider = {
  async voices(): Promise<VoiceInfo[]> {
    const list = await voiceStudioVoices({ start: true })
    return list.map((v) => ({ id: v.id, name: v.name, description: [v.language, v.kind, v.engine].filter(Boolean).join(' · ') || 'VoiceStudio voice' }))
  },

  async speak(a: SynthArgs): Promise<SynthOut> {
    const voice = a.voice.voiceId && !a.voice.voiceId.startsWith('clone:') ? a.voice.voiceId : 'default'
    const bytes = await voiceStudioSpeak({ text: a.text, voice, model: a.model ?? a.c.model, instructions: a.instructions, language: a.voice.language })
    const name = (await voiceStudioVoices().catch(() => [])).find((v) => v.id === voice)?.name
    return { bytes, ext: 'wav', model: a.model ?? a.c.model ?? 'VoiceStudio', voiceId: voice, voiceName: name }
  },

  async test(): Promise<string> {
    const s = voiceStudioState()
    if (!s.installed) throw new Error('VoiceStudio isn’t installed — install it in Generate → Voice.')
    return s.stage === 'running' ? `Running VoiceStudio ${s.version} on ${s.device ?? 'this PC'}` : `VoiceStudio ${s.version} is installed (starts when used)`
  }
}
