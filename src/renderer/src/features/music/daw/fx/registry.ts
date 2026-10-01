// The DAW's effects and instruments: built-ins plus the user's AI-made plugins (`plugin:<DawPlugin id>`,
// collection `dawPlugins`). `create` works in any BaseAudioContext (the live engine and OfflineAudioContext
// exports) and is async so AudioWorklet modules and impulse responses can load first.
//
// Beyond the contract: every instance also takes `set('bypass', true|false)` (or `set('on', …)`) to switch
// itself off without leaving the chain, `set('_rev', …)` rebuilds a plugin from its latest saved design, and
// instances carry `extras` (analysers, filter response, state) for the rack's live visuals.
import type { DawEffect } from '@shared/music'
import { db, loadCollection } from '@/stores/db'
import type { FxDef, FxRegistry, InstrumentRegistry } from '../contract'
import { defaultsOf, instantiate, type FxEntry, type FxInstanceX } from './dsp'
import { compressor, gate, limiter } from './effects/dynamics'
import { bitcrusher, distortion, eq, filter, saturation } from './effects/tone'
import { convolution, delay, reverb } from './effects/space'
import { chorus, flanger, phaser, tremolo } from './effects/modulation'
import { utility, width } from './effects/utility'
import { INSTRUMENTS, createInstrument } from './instruments'
import { createPlugin, pluginById, pluginDef, setBuiltinEffects } from './plugins'

/** Built-in effects in browser order (the first six match Suno Studio's). */
export const BUILTIN_FX: FxEntry[] = [compressor, convolution, delay, distortion, eq, gate, reverb, chorus, flanger, phaser, tremolo, filter, limiter, saturation, bitcrusher, width, utility]

const byId = new Map(BUILTIN_FX.map((e) => [e.def.id, e]))

// AI plugins can build on the built-ins (`effect` nodes) — plugins.ts can't import this module (it imports that one).
setBuiltinEffects({
  defs: () => BUILTIN_FX.map((e) => e.def),
  create: (ctx, effect) => {
    const entry = byId.get(effect.type)
    if (!entry) return Promise.reject(new Error(`No built-in effect "${effect.type}"`))
    return instantiate(ctx, entry.def, effect, entry.build)
  }
})

void loadCollection('dawPlugins').catch(() => {})

// Dev builds: the effects self-test from the console or STITCH_DEBUG_JS (`await __dawFx.selfTest()`).
if ((import.meta.env.DEV || import.meta.env.MODE === 'development') && typeof window !== 'undefined')
  (window as unknown as Record<string, unknown>).__dawFx = { selfTest: () => import('./selftest').then((m) => m.runFxSelfTest()) }

function pluginDefs(): FxDef[] {
  return db
    .all('dawPlugins')
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((p) => pluginDef(p))
}

export const fxRegistry: FxRegistry & { create(ctx: BaseAudioContext, effect: DawEffect): Promise<FxInstanceX> } = {
  list: () => [...BUILTIN_FX.map((e) => e.def), ...pluginDefs()],
  get(type) {
    if (type.startsWith('plugin:')) {
      const p = pluginById(type.slice(7))
      return p ? pluginDef(p) : undefined
    }
    return byId.get(type)?.def
  },
  async create(ctx, effect) {
    if (effect.type.startsWith('plugin:')) {
      const id = effect.type.slice(7)
      let plugin = pluginById(id)
      if (!plugin) {
        await loadCollection('dawPlugins').catch(() => {})
        plugin = pluginById(id)
      }
      return createPlugin(ctx, effect, plugin)
    }
    const entry = byId.get(effect.type)
    if (!entry) {
      // Unknown type (a newer project?): pass the sound through untouched.
      const def: FxDef = { id: effect.type, name: effect.name ?? 'Unknown effect', description: 'This effect is not available.', category: 'utility', params: [] }
      return instantiate(ctx, def, effect, (kit) => {
        const g = kit.gain(1)
        return { input: g, output: g, ctls: {} }
      })
    }
    return instantiate(ctx, entry.def, effect, entry.build)
  },
  defaults(type) {
    const def = fxRegistry.get(type)
    return def ? defaultsOf(def.params) : {}
  }
}

export const instruments: InstrumentRegistry = {
  list: () => INSTRUMENTS.map((i) => i.def),
  get: (type) => INSTRUMENTS.find((i) => i.def.id === type)?.def,
  create: (ctx, instrument, sample) => createInstrument(ctx, instrument, sample),
  defaults: (type) => {
    const def = INSTRUMENTS.find((i) => i.def.id === type)?.def
    return def ? defaultsOf(def.params) : {}
  }
}

export type { FxInstanceX, FxExtras } from './dsp'
