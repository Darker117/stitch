// App tools: voices — what the Voice studio does. A voice is one of: a saved voice (a designed or cloned sample kept as
// a preset: an audio asset tagged 'voice-preset'), a character's voice (`Character.voice`), or an engine's own speaker
// (Kokoro, Qwen3-TTS, Pocket TTS, ElevenLabs / OpenAI / Azure voices), addressed as "<engine>:<voice id>". Lines are
// spoken through `voice:speak` inside a flow plan (the voice engine goes where it fits next to the chat's model).
import { AudioLines, AudioWaveform, Library, Mic, PencilLine, Trash2, UserRound, Wand2 } from 'lucide-react'
import type { AppToolResult } from '@shared/agents'
import type { VoiceEngineInfo, VoiceInfo } from '@shared/ipc'
import type { Asset, Character, CharacterVoice, ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { describeVoice, presetMeta, previewLine, saveVoicePreset, voiceFromPreset } from '@/lib/voice'
import { db } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { asset, assetInfo, confirmed, fail, findCharacter, ok, originOf, str, toolFlow } from '../helpers'
import { navigateApp } from '../app-nav'
import { isPhone } from '@/lib/platform'
import { useVoiceStudio } from '@/features/voicestudio/store'
import type { AppTool, AppToolContext } from '../types'
import { clip, need } from './media-util'

// ─── Voices ──────────────────────────────────────────────────────────────────

async function engines(): Promise<VoiceEngineInfo[]> {
  return invoke('voice:engines').catch(() => [] as VoiceEngineInfo[])
}

const presets = (): Asset[] => db.all('assets').filter((a) => a.kind === 'audio' && a.tags?.includes('voice-preset')).sort((a, b) => b.createdAt - a.createdAt)

const presetName = (a: Asset): string => presetMeta(a)?.name || a.name

/** A saved voice by asset id, "clone:<id>" or name. */
function findPreset(want: string): Asset | undefined {
  const w = want.trim().replace(/^(clone|saved):/i, '')
  const all = presets()
  const low = w.toLowerCase()
  return all.find((a) => a.id === w) ?? all.find((a) => presetName(a).toLowerCase() === low) ?? (low.length > 2 ? all.find((a) => presetName(a).toLowerCase().includes(low)) : undefined)
}

/** The engine saved voices speak with: one that clones from a sample (Qwen3-TTS, else Pocket TTS). */
function cloner(list: VoiceEngineInfo[]): VoiceEngineInfo | undefined {
  return list.find((e) => e.id === 'qwen3' && e.installed && e.connectorId) ?? list.find((e) => e.id === 'pocket' && e.installed && e.connectorId)
}

interface Resolved {
  voice: CharacterVoice
  /** What it is, for results. */
  label: string
  kind: 'character' | 'saved' | 'engine' | 'design' | 'default'
  character?: Character
  note?: string
}

/**
 * A voice from what a model says: a character's name, a saved voice, "<engine>:<voice>", an engine voice id, or a
 * description (Qwen3-TTS designs it). `allowDesign: false` refuses descriptions (they need design_voice).
 */
async function resolveVoice(spec: string, opts: { allowDesign: boolean }): Promise<Resolved | { error: string }> {
  const s = spec.trim()
  if (!s || /^(default|narrator|any)$/i.test(s)) return { voice: {}, label: 'the default voice', kind: 'default' }
  const list = await engines()
  const all = db.all('characters')
  const low = s.toLowerCase()
  const exactChar = all.find((c) => c.id === s || c.name.toLowerCase() === low)
  const charVoice = (c: Character): Resolved => (c.voice ? { voice: c.voice, label: `${c.name}’s voice`, kind: 'character', character: c } : { voice: {}, label: 'the default voice', kind: 'character', character: c, note: `${c.name} has no voice yet — used the default. design_voice or set_character_voice gives them one.` })
  if (exactChar) return charVoice(exactChar)
  const preset = findPreset(s)
  if (preset) return { voice: voiceFromPreset(preset, cloner(list)?.connectorId), label: presetName(preset), kind: 'saved' }
  // "<engine>:<voice id>".
  const m = /^([a-z0-9]+):(.+)$/i.exec(s)
  const byPrefix = m ? list.find((e) => e.id === m[1].toLowerCase()) : undefined
  if (byPrefix && m) {
    if (!byPrefix.installed || !byPrefix.connectorId) return { error: `${byPrefix.name} isn’t set up${byPrefix.needsKey ? ' (it needs an API key under Connectors)' : ''}.` }
    return { voice: { connectorId: byPrefix.connectorId, voiceId: m[2] }, label: `${byPrefix.name} · ${m[2]}`, kind: 'engine' }
  }
  // A bare speaker id or name of an installed engine ("af_heart", "Ryan").
  for (const e of list.filter((x) => x.installed && x.connectorId)) {
    const v = e.voices?.find((x) => !x.id.startsWith('clone:') && (x.id.toLowerCase() === low || x.name.toLowerCase() === low))
    if (v) return { voice: { connectorId: e.connectorId, voiceId: v.id }, label: `${e.name} · ${v.name}`, kind: 'engine' }
  }
  // A short name that's part of a character's name.
  if (s.split(/\s+/).length <= 3) {
    const c = findCharacter(s)
    if (c) return charVoice(c)
  }
  if (!opts.allowDesign) return { error: `No character, saved voice or engine voice “${s}”. list_voices shows them; design_voice makes one from a description.` }
  const qwen = list.find((e) => e.id === 'qwen3' && e.installed && e.connectorId)
  if (!qwen) return { voice: {}, label: 'the default voice', kind: 'default', note: `No voice matches “${s}”, and designing one from a description needs Qwen3-TTS (Generate → Voice) — used the default voice.` }
  return { voice: { connectorId: qwen.connectorId, design: s }, label: `a voice designed from “${clip(s, 60)}”`, kind: 'design' }
}

function assignVoice(c: Character, voice: CharacterVoice | undefined): Promise<Character | undefined> {
  return db.update('characters', c.id, (cur) => ({ ...cur, voice, updatedAt: Date.now() }))
}

// ─── Tools ───────────────────────────────────────────────────────────────────

const listVoices: AppTool = {
  spec: {
    name: 'list_voices',
    group: 'voices',
    description:
      'Voices the user has: saved voices (designed or cloned), characters’ voices, singing voices for songs, and the voice engines. With `engine`, that engine’s own voices as "<engine>:<voice id>".',
    parameters: {
      type: 'object',
      properties: {
        engine: { type: 'string', enum: ['qwen3', 'kokoro', 'pocket', 'voicestudio', 'elevenlabs', 'openai', 'azure'], description: 'List this engine’s voices (voicestudio = the voice profiles made in VoiceStudio).' },
        query: { type: 'string', description: 'Filter by name, language or description.' }
      }
    }
  },
  ui: { running: 'Checking voices', done: 'Checked voices', icon: Library },
  async run(args, ctx) {
    await need('assets', 'characters', 'musicVoices', 'connectors')
    const list = await engines()
    const q = str(args.query).toLowerCase().trim()
    const match = (...parts: (string | undefined)[]): boolean => !q || parts.join(' ').toLowerCase().includes(q)
    if (str(args.engine)) {
      const e = list.find((x) => x.id === str(args.engine))
      if (!e) return fail(`No voice engine “${str(args.engine)}”.`)
      if (!e.installed || !e.connectorId) return fail(`${e.name} isn’t set up${e.needsKey ? ' — it needs an API key under Connectors' : ' — install it in Generate → Voice'}.`)
      let voices: VoiceInfo[] = e.voices ?? []
      if (!voices.length) voices = await invoke('voice:voices', e.connectorId).catch(() => [])
      const shown = voices.filter((v) => !v.id.startsWith('clone:') && match(v.name, v.description, ...Object.values(v.labels ?? {})))
      const limit = ctx.voice ? 12 : 60
      return ok({
        engine: e.name,
        voices: shown.slice(0, limit).map((v) => ({ id: `${e.id}:${v.id}`, name: v.name, ...(ctx.voice ? {} : { about: clip(v.description, 80), ...(v.labels ? { labels: v.labels } : {}) }) })),
        ...(shown.length > limit ? { more: shown.length - limit } : {})
      })
    }
    const def = useSettings.getState().settings?.defaultVoice?.connectorId
    const saved = presets()
      .filter((a) => match(presetName(a), presetMeta(a)?.design, presetMeta(a)?.language))
      .map((a) => {
        const p = presetMeta(a) ?? {}
        return { id: a.id, name: presetName(a), kind: p.design ? 'designed' : 'cloned', ...(p.language ? { language: p.language } : {}), ...(ctx.voice ? {} : { about: clip(p.design ?? (p.sampleText ? `“${p.sampleText}”` : undefined), 80) }) }
      })
    const characters = db
      .all('characters')
      .filter((c) => c.voice && match(c.name))
      .map((c) => ({ character: c.name, voice: describeVoice(c.voice).title }))
    const singing = db
      .all('musicVoices')
      .filter((v) => match(v.name, v.description))
      .map((v) => ({ id: v.id, name: v.name }))
    return ok({
      saved,
      characters: ctx.voice ? characters.slice(0, 8) : characters.slice(0, 40),
      ...(singing.length ? { singing, singingNote: 'Singing voices are for songs (compose_song singing_voice), not speech.' } : {}),
      engines: list
        .filter((e) => e.id !== 'device')
        .map((e) => ({
          id: e.id,
          name: e.name,
          ready: e.installed,
          ...(e.connectorId && e.connectorId === def ? { default: true } : {}),
          ...(ctx.voice ? {} : { clones: e.supportsCloning || undefined, designs: e.id === 'qwen3' || undefined, where: e.device, examples: e.voices?.filter((v) => !v.id.startsWith('clone:')).slice(0, 4).map((v) => `${e.id}:${v.id}`) })
        }))
    })
  }
}

const speak: AppTool = {
  spec: {
    name: 'speak',
    group: 'voices',
    core: true,
    generative: true,
    description:
      'Voice a line of dialogue or narration as an audio clip. `voice`: a saved character’s name, a saved voice, an engine voice ("kokoro:af_heart"), or a short description of a new voice (designed on the fly).',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        voice: { type: 'string', description: 'Character name, saved voice name/id, "<engine>:<voice id>", or a description. Default: the default voice.' },
        character: { type: 'string', description: 'Saved character whose voice to use (same as voice with their name).' },
        delivery: { type: 'string', description: 'How to say it, e.g. "whispering, afraid".' }
      },
      required: ['text']
    }
  },
  ui: { running: 'Speaking', done: 'Spoke', icon: AudioLines, detail: 'text' },
  async run(args, ctx) {
    const text = str(args.text).trim()
    if (!text) return fail('Nothing to say.')
    await need('assets', 'characters', 'connectors')
    // `character` (the old argument) must be a saved character; `voice`, when given too, is how they sound this time.
    let character: Character | undefined
    if (str(args.character).trim()) {
      character = findCharacter(args.character)
      if (!character) return fail(`No saved character “${str(args.character)}”. Use voice for anyone else.`)
    }
    const r = await resolveVoice(str(args.voice) || character?.id || '', { allowDesign: true })
    if ('error' in r) return fail(r.error)
    return speakWith(text, character && !r.character ? { ...r, character } : r, str(args.delivery).trim() || undefined, ctx)
  }
}

async function speakWith(text: string, r: Resolved, delivery: string | undefined, ctx: AppToolContext): Promise<AppToolResult> {
  // The voice engine where there's room next to the chat's model.
  const run = await toolFlow(ctx, { voice: { design: r.kind === 'design' } }, text)
  try {
    const a: Asset = await run.step('voice', () =>
      invoke('voice:speak', {
        text,
        voice: r.voice,
        instructions: delivery,
        origin: originOf(ctx),
        characterIds: r.character ? [r.character.id] : undefined,
        projectId: ctx.projectId,
        name: r.character ? `${r.character.name} line` : 'Voice line'
      })
    )
    const note = [r.note, typeof a.params?.note === 'string' ? a.params.note : undefined].filter(Boolean).join(' ')
    return ok({ ...assetInfo(a.id), voice: r.label, ...(note ? { note } : {}) }, { assets: [a.id] })
  } finally {
    run.done()
  }
}

const designVoice: AppTool = {
  spec: {
    name: 'design_voice',
    group: 'voices',
    generative: true,
    description: 'Make a new voice from a description (Qwen3-TTS voice design) and keep it as a saved voice; optionally give it to a character.',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: 'Age, gender, accent, texture, pace, mood — e.g. "a husky, amused woman in her fifties with a slow Southern drawl".' },
        name: { type: 'string', description: 'Name for the saved voice.' },
        sample_text: { type: 'string', description: 'The line its sample says (the voice is cloned from it afterwards).' },
        language: { type: 'string', description: 'e.g. English, Japanese (default: auto).' },
        character: { type: 'string', description: 'Saved character to give it to.' }
      },
      required: ['description']
    }
  },
  ui: { running: 'Designing a voice', done: 'Designed a voice', icon: Wand2, detail: 'description' },
  async run(args, ctx) {
    const description = str(args.description).trim()
    if (!description) return fail('Describe the voice.')
    await need('assets', 'characters', 'connectors')
    const qwen = (await engines()).find((e) => e.id === 'qwen3')
    if (!qwen?.installed) return fail('Voice design needs Qwen3-TTS — the user can install it in Generate → Voice.')
    let character: Character | undefined
    if (str(args.character).trim()) {
      character = findCharacter(args.character)
      if (!character) return fail(`No saved character “${str(args.character)}”.`)
    }
    const language = str(args.language).trim() || undefined
    const text = str(args.sample_text).trim() || previewLine(language)
    const name = str(args.name).trim() || (character ? `${character.name} voice` : clip(description.split(/[,.—]/)[0], 40) ?? 'Designed voice')
    const run = await toolFlow(ctx, { voice: { design: true } }, description)
    let a: Asset
    try {
      a = await run.step('voice', () => invoke('voice:design', { description, text, language, name, characterIds: character ? [character.id] : undefined }))
    } finally {
      run.done()
    }
    await saveVoicePreset(a, { name, sampleText: text, design: description, language })
    if (character) await assignVoice(character, { connectorId: qwen.connectorId, sampleAssetId: a.id, sampleText: text, design: description, language })
    return ok({ voice: { id: a.id, name }, sample: assetInfo(a.id), ...(character ? { givenTo: character.name } : {}) }, { assets: [a.id] })
  }
}

const cloneVoice: AppTool = {
  spec: {
    name: 'clone_voice',
    group: 'voices',
    description:
      'Make a saved voice from a recording in the library (5–20 s of clean speech works best). The transcript (exact words spoken) gives the closest likeness. engine elevenlabs clones into the user’s ElevenLabs account instead.',
    parameters: {
      type: 'object',
      properties: {
        asset_id: { type: 'string', description: 'The audio clip to clone.' },
        name: { type: 'string' },
        transcript: { type: 'string', description: 'Exactly what is said in the clip.' },
        language: { type: 'string' },
        engine: { type: 'string', enum: ['local', 'elevenlabs'], description: 'Default local (Qwen3-TTS / Pocket TTS).' },
        character: { type: 'string', description: 'Saved character to give it to.' }
      },
      required: ['asset_id', 'name']
    }
  },
  ui: { running: 'Cloning a voice', done: 'Cloned a voice', icon: Mic, detail: 'name' },
  async run(args) {
    await need('assets', 'characters', 'connectors')
    const a = asset(args.asset_id)
    if (!a) return fail(`No library item ${str(args.asset_id)}.`)
    if (a.kind !== 'audio') return fail('Clone from an audio clip (a recording of someone speaking).')
    let character: Character | undefined
    if (str(args.character).trim()) {
      character = findCharacter(args.character)
      if (!character) return fail(`No saved character “${str(args.character)}”.`)
    }
    const name = str(args.name).trim() || a.name
    const transcript = str(args.transcript).trim() || undefined
    const language = str(args.language).trim() || undefined
    const list = await engines()
    const notes: string[] = []
    if ((a.duration ?? 0) > 25) notes.push('The clip is long — 5–20 seconds of clean speech clones best.')
    if (str(args.engine) === 'elevenlabs') {
      const eleven = list.find((e) => e.id === 'elevenlabs')
      if (!eleven?.installed || !eleven.connectorId) return fail('ElevenLabs isn’t set up — it needs an API key under Connectors.')
      const { voiceId } = await invoke('voice:clone', { connectorId: eleven.connectorId, name, sampleAssetId: a.id, sampleText: transcript })
      if (character) await assignVoice(character, { connectorId: eleven.connectorId, voiceId, sampleAssetId: a.id, sampleText: transcript, language })
      return ok({ voice: { id: `elevenlabs:${voiceId}`, name }, ...(character ? { givenTo: character.name } : {}), ...(notes.length ? { notes } : {}) }, { assets: [a.id] })
    }
    const eng = cloner(list)
    if (!eng?.connectorId) return fail('Cloning needs Qwen3-TTS or Pocket TTS — the user can install one in Generate → Voice.')
    // Checks the clip converts for the engine (local cloning happens per line, from the sample).
    await invoke('voice:clone', { connectorId: eng.connectorId, name, sampleAssetId: a.id, sampleText: transcript })
    if (eng.id === 'qwen3' && !transcript) notes.push('Without a transcript only the timbre is cloned — give the exact words for a closer likeness.')
    await saveVoicePreset(a, { name, sampleText: transcript, language })
    if (character) await assignVoice(character, { connectorId: eng.connectorId, sampleAssetId: a.id, sampleText: transcript, language })
    return ok({ voice: { id: a.id, name }, engine: eng.name, ...(character ? { givenTo: character.name } : {}), ...(notes.length ? { notes } : {}) }, { assets: [a.id] })
  }
}

const renameVoice: AppTool = {
  spec: {
    name: 'rename_voice',
    group: 'voices',
    description: 'Rename a saved voice.',
    parameters: { type: 'object', properties: { voice: { type: 'string', description: 'Saved voice id or name.' }, name: { type: 'string' } }, required: ['voice', 'name'] }
  },
  ui: { running: 'Renaming a voice', done: 'Renamed a voice', icon: PencilLine, detail: 'name' },
  async run(args) {
    await need('assets')
    const a = findPreset(str(args.voice))
    if (!a) return fail(`No saved voice “${str(args.voice)}”. list_voices shows them.`)
    const name = str(args.name).trim().slice(0, 80)
    if (!name) return fail('Give a name.')
    const was = presetName(a)
    await saveVoicePreset(a, { ...(presetMeta(a) ?? {}), name })
    return ok({ id: a.id, was, name })
  }
}

const deleteVoice: AppTool = {
  spec: {
    name: 'delete_voice',
    group: 'voices',
    destructive: true,
    description: 'Remove a saved voice from the saved voices. Its sample clip stays in the library unless delete_sample (characters using it keep working either way).',
    parameters: { type: 'object', properties: { voice: { type: 'string', description: 'Saved voice id or name.' }, delete_sample: { type: 'boolean' } }, required: ['voice'] }
  },
  ui: { running: 'Removing a voice', done: 'Removed a voice', icon: Trash2 },
  async run(args) {
    await need('assets', 'characters')
    const a = findPreset(str(args.voice))
    if (!a) return fail(`No saved voice “${str(args.voice)}”. list_voices shows them.`)
    const name = presetName(a)
    const users = db.all('characters').filter((c) => c.voice?.sampleAssetId === a.id).map((c) => c.name)
    if (args.delete_sample === true) await invoke('assets:delete', a.id, true)
    else {
      const { voicePreset: _p, ...params } = a.params ?? {}
      await db.patch('assets', a.id, { tags: (a.tags ?? []).filter((t) => t !== 'voice-preset'), params })
    }
    return ok({ removed: name, ...(users.length ? { stillUsedBy: users } : {}), sample: args.delete_sample === true ? (users.length ? 'kept for the characters using it' : 'deleted') : 'kept in the library' })
  }
}

const setCharacterVoice: AppTool = {
  spec: {
    name: 'set_character_voice',
    group: 'voices',
    description: 'Give a saved character a voice (used for their lines, narration and clips): a saved voice, an engine voice ("kokoro:af_heart"), another character’s voice, or "none". For a new voice from a description use design_voice with character.',
    parameters: {
      type: 'object',
      properties: { character: { type: 'string' }, voice: { type: 'string', description: 'Saved voice id/name, "<engine>:<voice id>", a character name, or "none".' } },
      required: ['character', 'voice']
    }
  },
  ui: { running: 'Setting a voice', done: 'Set a voice', icon: UserRound, detail: 'character' },
  async run(args) {
    await need('assets', 'characters', 'connectors')
    const c = findCharacter(args.character)
    if (!c) return fail(`No saved character “${str(args.character)}”.`)
    if (/^(none|no voice|clear)$/i.test(str(args.voice).trim())) {
      await assignVoice(c, undefined)
      return ok({ character: c.name, voice: 'none (the default voice speaks for them)' })
    }
    const r = await resolveVoice(str(args.voice), { allowDesign: false })
    if ('error' in r) return fail(r.error)
    if (r.kind === 'default') return fail('Name the voice to give them (list_voices), or use design_voice with character.')
    if (r.character?.id === c.id) return ok({ character: c.name, voice: r.label, note: 'Already theirs.' })
    if (r.kind === 'character' && !r.character?.voice) return fail(r.note ?? 'That character has no voice.')
    await assignVoice(c, r.voice)
    return ok({ character: c.name, voice: r.label })
  }
}

const setVoiceChatVoice: AppTool = {
  spec: {
    name: 'set_voice_chat_voice',
    group: 'voices',
    description:
      'Voice chat’s voice and how it talks (like the voice chip and the settings in the voice chat window). voice: a local engine preset ("Heart", "kokoro:af_heart", "pocket:alba", "qwen3:Ryan"), one of the user’s ElevenLabs voices (by name), one of the user’s characters (their own voice), "default" for the default voice, or "list" to see the choices. eleven_model: the ElevenLabs model its ElevenLabs voices speak with (eleven_v4_turbo = real time with audio tags, the default; eleven_flash_v2_5 = fastest, no tags; eleven_v4 / eleven_v3 = slower to start). patience: how long it waits through the user’s pauses before answering (quick | normal | patient). mode: turns (natural turns, the default) | micro (experimental micro-turns) | haru (Haru-4B, a full-duplex speech-to-speech model that hears and talks at the same time in the picked voice — a conversation partner only: no tools, no agent, not a source of facts; needs ~12 GB of one GPU); a call in progress starts over in the new style. haru: status | install (its own Python + PyTorch + the 10.5 GB model — only with the user’s yes: confirm: true) | remove (its environment and model — confirm: true). add_voice: kokoro | pocket | qwen3 = install a local voice engine that isn’t on this PC yet and speak with it (Kokoro is the one that answers in real time; a download, so only with the user’s yes: confirm: true; "list" shows which are installed); a call in progress pauses while it installs. hold: true / false = hold the floor in a natural-turns call (it stops talking and waits until hold: false), stop: true = stop what it’s saying now. A call in progress switches the voice from its next sentence on (the old voice’s model is unloaded, the new one loads when the user next talks; a Haru call starts over with the new voice); everything is remembered for later calls.',
    parameters: {
      type: 'object',
      properties: {
        voice: { type: 'string', description: 'Voice name / "<engine>:<id>" / character name / "default" / "list".' },
        eleven_model: { type: 'string', description: 'ElevenLabs model id (eleven_v4_turbo, eleven_flash_v2_5, eleven_v4, eleven_v3…).' },
        patience: { type: 'string', enum: ['quick', 'normal', 'patient'] },
        mode: { type: 'string', enum: ['turns', 'micro', 'haru'] },
        haru: { type: 'string', enum: ['status', 'install', 'remove'], description: 'Haru-4B’s setup: what it needs, or install / remove it (confirm: true).' },
        add_voice: { type: 'string', enum: ['kokoro', 'pocket', 'qwen3'], description: 'Install this local voice engine and switch voice chat to it (confirm: true).' },
        hold: { type: 'boolean', description: 'Natural turns, during a call: true = it stops talking and won’t answer until hold: false.' },
        stop: { type: 'boolean', description: 'During a call: stop what it’s saying now (the call goes on).' },
        confirm: { type: 'boolean', description: 'The user said yes (installing a voice engine, installing or removing Haru).' },
        reactions: { type: 'boolean', description: 'Natural turns: react while the user talks — "mm-hm", a laugh, a real cut-in now and then (default on).' }
      }
    }
  },
  ui: { running: 'Changing the voice', done: 'Changed the voice', icon: AudioLines, detail: 'voice' },
  async run(args) {
    const want = str(args.voice).trim()
    // Loaded on use: voice chat itself imports the agent (and so this catalogue).
    const { useVoiceChat } = await import('@/lib/voice-chat/conversation')
    const vc = useVoiceChat.getState()
    const changed: Record<string, unknown> = {}
    if (args.patience && ['quick', 'normal', 'patient'].includes(str(args.patience))) {
      await vc.setPatience(str(args.patience) as 'quick' | 'normal' | 'patient')
      changed.patience = args.patience
    }
    if (args.eleven_model) {
      await vc.setElevenModel(str(args.eleven_model))
      changed.eleven_model = args.eleven_model
    }
    const haru = str(args.haru)
    if (haru === 'status' || haru === 'install' || haru === 'remove') {
      const st = await invoke('voice:haruStatus')
      const view = (s: typeof st): Record<string, unknown> => ({
        installed: s.installed,
        model: s.model,
        ready: s.ready,
        state: s.state,
        gpu: s.gpu ? `${s.gpu.name} (GPU ${s.gpu.index})` : undefined,
        ...(s.fits ? {} : { cannot: s.why }),
        ...(s.ready ? {} : { toDownload: `${(s.downloadBytes / 1024 ** 3).toFixed(1)} GB` }),
        ...(s.installing ? { installing: `${s.installing.label}${s.installing.detail ? ` · ${s.installing.detail}` : ''}` } : {}),
        ...(s.error ? { error: s.error } : {})
      })
      if (haru === 'status') return ok({ haru: view(st) })
      // A 13 GB download or deleting it: always the user's own yes, whatever the approval mode.
      if (args.confirm !== true)
        return askYes(haru === 'install' ? 'Installing Haru' : 'Removing Haru', haru === 'install' ? `downloads about ${(st.downloadBytes / 1024 ** 3).toFixed(1)} GB (its own Python, PyTorch and the 10.5 GB model) and uses ~12 GB of the GPU during calls` : 'deletes its Python environment and the 10.5 GB model (they download again to use it)')
      if (haru === 'remove') return ok({ haru: view(await invoke('voice:haruRemove')) })
      if (st.ready) return ok({ haru: view(st), note: 'Already installed.' })
      if (!st.fits) return fail(st.why ?? 'This PC has no GPU big enough for Haru.')
      void invoke('voice:haruInstall').catch(() => undefined)
      return ok({ haru: view(await invoke('voice:haruStatus')), note: 'Installing in the background — the voice chat window shows its progress. Ask with haru: "status" later.' })
    }
    if (args.mode && ['turns', 'micro', 'haru'].includes(str(args.mode))) {
      await vc.setMode(str(args.mode) as 'turns' | 'micro' | 'haru')
      changed.mode = args.mode
    }
    if (args.stop === true) {
      vc.interrupt()
      changed.stopped = true
    }
    if (typeof args.hold === 'boolean') {
      useVoiceChat.getState().hold(args.hold)
      changed.holding = useVoiceChat.getState().holding
    }
    const add = str(args.add_voice)
    if (add === 'kokoro' || add === 'pocket' || add === 'qwen3') {
      const { engines } = await invoke('voice:chatVoices')
      const e = engines?.find((x) => x.id === add)
      if (!e) return fail('This device can’t install voice engines (they live on the PC).')
      if (e.installed) return ok({ ...changed, note: `${e.name} is already installed — pick one of its voices with voice.` })
      // A download of hundreds of MB: always the user's own yes, whatever the approval mode.
      if (args.confirm !== true) return askYes(`Installing ${e.name}`, `downloads about ${(e.downloadBytes / 1024 ** 2).toFixed(0)} MB into Stitch’s voice engine; a voice call in progress pauses while it installs`)
      void useVoiceChat
        .getState()
        .addVoice(add)
        .catch(() => undefined)
      return ok({ ...changed, installing: e.name, note: 'Installing in the background — voice chat speaks with it once it’s in (the voice chat window shows the progress).' })
    }
    if (typeof args.reactions === 'boolean') {
      const { useSettings } = await import('@/stores/settings')
      await useSettings.getState().update({ voiceChat: { reactions: args.reactions } })
      changed.reactions = args.reactions
    }
    if (!want) return Object.keys(changed).length ? ok(changed) : fail('Say what to change: voice, eleven_model, patience, mode, reactions, add_voice, hold or stop.')
    const { options, current, eleven, engines } = await invoke('voice:chatVoices')
    if (/^(list|options|\?)$/i.test(want)) {
      const by = (g: string): string[] => options.filter((o) => o.group === g).map((o) => o.name)
      const missing = (engines ?? []).filter((e) => !e.installed).map((e) => `${e.name} (${e.id}) — ${e.hint}, about ${(e.downloadBytes / 1024 ** 2).toFixed(0)} MB`)
      return ok({ current: options.find((o) => o.key === current)?.name ?? 'default voice', yourCharacters: by('yours'), kokoro: by('kokoro'), pocketTts: by('pocket'), qwen3Tts: by('qwen3'), elevenLabs: by('elevenlabs'), ...(eleven ? { elevenModel: eleven.model, elevenModels: eleven.models.map((m) => m.value) } : {}), ...(missing.length ? { notInstalled: missing, toInstall: 'add_voice: "<id>" with the user’s yes (confirm: true)' } : {}) })
    }
    if (/^(default|reset|none)$/i.test(want)) {
      await useVoiceChat.getState().setVoice(null)
      return ok({ voice: 'default voice' })
    }
    const w = want.toLowerCase()
    const hit =
      options.find((o) => o.key.toLowerCase() === w) ??
      options.find((o) => o.name.toLowerCase() === w) ??
      options.find((o) => o.key.toLowerCase().endsWith(`:${w}`)) ??
      options.find((o) => o.name.toLowerCase().includes(w))
    if (!hit) return fail(`No voice voice chat can use matches “${want}” — call with "list" to see them.`)
    await useVoiceChat.getState().setVoice(hit.pick)
    return ok({ ...changed, voice: hit.name, detail: hit.detail, speaking: useVoiceChat.getState().phase !== 'off' ? 'switches from the next sentence' : 'used for the next call' })
  }
}

export function guide(): string {
  return '- speak takes a character’s name, a saved voice, an engine voice ("kokoro:af_heart") or a short voice description; list_voices shows what there is.'
}

const askYes = (what: string, why: string): AppToolResult => ({ text: JSON.stringify({ ok: false, needsConfirmation: true, error: `${what} ${why}. Tell the user and ask; only if they say yes, call again with confirm: true.` }) })

const voiceStudio: AppTool = {
  spec: {
    name: 'voice_studio',
    group: 'voices',
    description:
      'VoiceStudio — the full voice app packaged into the Voice studio (Generate → Voice → VoiceStudio): cloning, voice design, dubbing, audiobooks, transcription with its own engines. status / install (downloads ≈ 205 MB + a ≈ 9 GB runtime: always asks first) / start / stop (frees its GPU) / voices (its voice profiles; speak them with speak voice "voicestudio:<id>") / open (shows it) / remove (to the Recycle Bin; asks first). Its own screens are a separate page: ui_snapshot / ui_act don’t reach inside it (look_at_screen sees it).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'install', 'start', 'stop', 'voices', 'open', 'remove'] },
        with_voices: { type: 'boolean', description: 'remove: also its voices and projects (this profile’s VoiceStudio data).' },
        confirm: { type: 'boolean', description: 'Only after the user clearly said yes to exactly this.' }
      },
      required: ['action']
    }
  },
  ui: { running: 'Working on VoiceStudio', done: 'Worked on VoiceStudio', icon: AudioWaveform, detail: 'action' },
  async run(args, ctx) {
    if (isPhone) return fail('VoiceStudio runs on the PC — open Generate → Voice there.')
    const action = str(args.action)
    const st = await invoke('voicestudio:status')
    const brief = (s = st): Record<string, unknown> => ({
      stage: s.stage,
      installed: s.installed,
      ...(s.version ? { version: s.version } : {}),
      ...(s.device ? { device: s.device } : {}),
      ...(s.install ? { installing: `${s.install.phase}${s.install.label ? ` · ${s.install.label}` : ''}` } : {}),
      ...(s.error ? { error: s.error } : {}),
      folder: s.dir,
      ...(s.freeBytes !== undefined ? { free_gb: Math.round(s.freeBytes / 1e8) / 10 } : {})
    })
    if (action === 'status') return ok({ ...brief(), ...(useVoiceStudio.getState().where ? { open_page: useVoiceStudio.getState().where } : {}) })
    if (action === 'install') {
      if (st.installed) return ok({ note: 'VoiceStudio is already installed.', ...brief() })
      // A download of gigabytes: the user's yes every time, whatever the approval mode.
      if (args.confirm !== true) return askYes('Installing VoiceStudio', `downloads its release (≈ 205 MB) from GitHub and its Python runtime (≈ 9 GB) into ${st.dir}`)
      await invoke('voicestudio:install')
      return ok({ note: 'Installing — it takes a while (the runtime is the long step); voice_studio status shows progress.' })
    }
    if (action === 'start') {
      if (!st.installed) return fail('VoiceStudio isn’t installed — voice_studio install (asks the user first).')
      return ok(brief(await invoke('voicestudio:start')))
    }
    if (action === 'stop') {
      if (!confirmed(args, ctx, 'caution')) return askYes('Stopping VoiceStudio', 'ends what it is doing right now (a dub, an audiobook, a generation)')
      await invoke('voicestudio:stop')
      return ok({ note: 'Stopped — its GPU memory is free; it starts again when it’s used.' })
    }
    if (action === 'voices') {
      if (!st.installed) return fail('VoiceStudio isn’t installed.')
      const list = await invoke('voicestudio:voices', { start: true })
      return ok({ voices: list.slice(0, ctx.voice ? 12 : 80).map((v) => ({ id: `voicestudio:${v.id}`, name: v.name, ...(v.language ? { language: v.language } : {}), ...(v.kind ? { kind: v.kind } : {}) })), ...(list.length ? {} : { note: 'No voices yet — make one in VoiceStudio (clone or design).' }) })
    }
    if (action === 'open') {
      useVoiceStudio.getState().setView('studio')
      if (!navigateApp('/generate/voice')) return fail('No Stitch window is showing pages right now.')
      return ok({ note: st.installed ? 'Opened VoiceStudio.' : 'Opened the Voice studio — VoiceStudio isn’t installed yet (its Install button is there).' })
    }
    if (action === 'remove') {
      if (!st.installed) return ok({ note: 'VoiceStudio isn’t installed.' })
      if (!confirmed(args, ctx, 'unsafe')) return askYes('Removing VoiceStudio', `moves its app and runtime${args.with_voices === true ? ' and the voices made in it' : ''} to the Recycle Bin`)
      await invoke('voicestudio:remove', { data: args.with_voices === true })
      return ok({ note: 'Removed (in the Recycle Bin).' })
    }
    return fail('action is status, install, start, stop, voices, open or remove.')
  }
}

export const tools: AppTool[] = [listVoices, speak, designVoice, cloneVoice, renameVoice, deleteVoice, setCharacterVoice, setVoiceChatVoice, voiceStudio]
