// App tools: the Studio's editing engines — FilmCraft (the Edit tab, ArtCraft's open-source Premiere) and EffectCraft
// (the Effects tab, its After Effects). Agents edit through the same engine commands the tabs send: every menu item,
// shortcut and panel gesture is a command (693 in FilmCraft, 669 in EffectCraft), undoable in the engine's history.
// `film_edit` reads the sequence, looks at frames (vision), runs commands, sets keyframes, exports to the library;
// `motion_edit` builds compositions (text, shapes, solids, effects, keyframes, text animators, After Effects-style
// scripts) and renders them with alpha onto the Edit timeline.
import { Clapperboard, Wand2 } from 'lucide-react'
import type { AppToolResult } from '@shared/agents'
import type { FilmClip, FilmDoc, FilmStep, MotionDoc, MotionProp } from '@shared/craft'
import type { ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { assetInfo, bool, fail, failed, num, ok, str } from '../helpers'
import type { AppTool, AppToolContext } from '../types'
import { findTimeline } from './studio'

const r2 = (n: number): number => Math.round(n * 100) / 100

const b64 = (bytes: Uint8Array): string => {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

/** The sequence in words a model can act on: tracks, clips (ids, times, effects), transitions, captions, markers. */
function describeFilm(doc: FilmDoc, detail: boolean): Record<string, unknown> {
  const clip = (c: FilmClip): Record<string, unknown> => ({
    clip: c.id,
    name: c.name,
    kind: c.kind,
    start: r2(c.start),
    end: r2(c.end),
    source_in: r2(c.sourceIn),
    ...(c.speed !== 1 ? { speed: c.speed } : {}),
    ...(c.reverse ? { reverse: true } : {}),
    ...(!c.enabled ? { disabled: true } : {}),
    ...(c.link !== undefined ? { linked_to: c.link } : {}),
    ...(c.assetId ? { asset: c.assetId } : {}),
    effects: c.effects.map((e, i) => ({
      index: i,
      effect: e.effect,
      ...(!e.enabled ? { off: true } : {}),
      ...(detail ? { params: Object.fromEntries(Object.entries(e.params).map(([k, p]) => [k, p.keyframes ? { value: p.value, keyframes: p.keyframes } : p.value])) } : { animated: Object.entries(e.params).filter(([, p]) => p.keyframes > 0).map(([k]) => k) })
    }))
  })
  return {
    sequence: { name: doc.sequence.name, size: `${doc.sequence.width}×${doc.sequence.height}`, fps: doc.sequence.fps, duration: r2(doc.sequence.duration), ...(doc.sequence.markIn !== undefined ? { in: r2(doc.sequence.markIn) } : {}), ...(doc.sequence.markOut !== undefined ? { out: r2(doc.sequence.markOut) } : {}) },
    video: doc.video.map((t, i) => ({ track: `V${i + 1}`, id: t.id, ...(t.locked ? { locked: true } : {}), ...(!t.enabled ? { hidden: true } : {}), clips: t.clips.map(clip), transitions: t.transitions.map((x) => ({ id: x.id, effect: x.effect, start: r2(x.start), duration: r2(x.duration), from: x.from, to: x.to })) })),
    audio: doc.audio.map((t, i) => ({ track: `A${i + 1}`, id: t.id, ...(t.muted ? { muted: true } : {}), ...(t.solo ? { solo: true } : {}), clips: t.clips.map(clip) })),
    captions: doc.captions.map((t) => ({ track: t.label, id: t.id, name: t.name, captions: t.captions.map((c) => ({ caption: c.id, start: r2(c.start), end: r2(c.end), text: c.text, ...(c.speaker ? { speaker: c.speaker } : {}) })) })),
    markers: doc.markers.map((m) => ({ time: r2(m.time), name: m.name, ...(m.comment ? { comment: m.comment } : {}) })),
    project_items: doc.items.map((i) => ({ item: i.id, name: i.name, type: i.type, ...(i.assetId ? { asset: i.assetId } : {}) })),
    undo: doc.undo.slice(-8)
  }
}

function describeMotion(doc: MotionDoc): Record<string, unknown> {
  return {
    items: doc.items.map((i) => ({ item: i.id, name: i.name, type: i.type, ...(i.size ? { size: `${i.size[0]}×${i.size[1]}` } : {}), ...(i.duration !== undefined ? { duration: i.duration } : {}) })),
    active_comp: doc.comp
      ? {
          comp: doc.comp.id,
          name: doc.comp.name,
          size: `${doc.comp.width}×${doc.comp.height}`,
          fps: doc.comp.fps,
          duration: doc.comp.duration,
          work_area: doc.comp.workArea,
          layers: doc.comp.layers.map((l) => ({ layer: l.id, index: l.index, name: l.name, type: l.type, in: r2(l.in), out: r2(l.out), start: r2(l.start), blend: l.blendMode, ...(l.parent !== null ? { parent: l.parent } : {}), ...(l.switches.three_d ? { three_d: true } : {}) }))
        }
      : null,
    time: doc.time,
    undo: doc.undo.slice(-8)
  }
}

/** A property tree, trimmed to what a model needs: path, value, keys. */
function trimTree(p: MotionProp, depth = 0): Record<string, unknown> | null {
  if (depth > 6) return null
  if (p.children?.length) {
    const kids = p.children.map((c) => trimTree(c, depth + 1)).filter(Boolean)
    return kids.length ? { group: p.name, path: p.path, children: kids } : null
  }
  if (!p.type) return null
  return { path: p.path, name: p.name, type: p.type, value: p.value, ...(p.keys?.length ? { keys: p.keys.map((k) => ({ time: r2(k.time), value: k.value, ...(k.in ? { interp: k.in } : {}) })) } : {}), ...(p.expression ? { expression: p.expression } : {}) }
}

async function timelineOf(args: Record<string, unknown>): Promise<ID | AppToolResult> {
  const tl = await findTimeline(args.timeline)
  return tl ? tl.id : fail('Which timeline? Name it, or open one in the Studio. list_timelines lists them.')
}

function steps(v: unknown): FilmStep[] {
  return (Array.isArray(v) ? v : []).filter((x) => x && typeof x === 'object' && typeof (x as { id?: unknown }).id === 'string').map((x) => ({ id: (x as { id: string }).id, params: ((x as { params?: Record<string, unknown> }).params ?? {}) as Record<string, unknown> }))
}

const FILM_GUIDE = `Times are seconds unless a command's params say ticks (254016000000 ticks = 1 s; pass ticks as integers). Clip, track, item and caption ids come from inspect. Useful commands: timeline.place {item, track:"V1"|"A2"|"new", seconds, insert, sourceIn?(ticks), duration?(ticks)}, timeline.move {moves:[{clip, track, time(ticks)}], insert}, timeline.trim {clip, edge:"in"|"out", mode:"regular"|"ripple", delta(ticks)}, timeline.razor {time(ticks), track?, clip?}, sequence.addEdit {time}, edit.clear / edit.rippleDelete {clips}, timeline.roll / slip / slide {…, delta}, timeline.rateStretch, clip.speedDuration {clips, speed(%), reverse}, effects.apply {clips, effect:"gaussian_blur"|"Gaussian Blur"|…}, effects.setParam {clip, effect(id or index), param, value, time?(ticks), keyframe?}, sequence.applyVideoTransition {clip, effect:"cross_dissolve"|…, edge:"in"|"out", frames}, lumetri.applyPreset {name, clips} (lumetri.presets lists looks), graphics.newText {text, position:[x,y], size, time(ticks), seconds}, graphics.set {clip, layer, props:{font, font_style, size, fill_color, stroke, background, shadow, position…}}, graphics.template.list / apply {template, values, time}, captions.newTrack / captions.add {text, seconds, durationSeconds} / captions.setStyle {track:"C1", size, color, background, anchor}, transcript.generate / transcript.createCaptions, essentialSound.setType {clips, type:"dialogue"|"music"|"sfx"|"ambience"} / essentialSound.autoMatch / generateDucking, clipMixer.set, mixer.setStrip {strip:"A1", volumeDb, pan}, markers.add {target:"program", time, name}, sequence.addTracks {video, audio}. Stitch's own steps: timeline.placeAssets {assets:[library asset ids], track, seconds, insert?, range?:{in,out}} (imports and places in one step), keyframe.set {clip, effect, param, seconds(sequence time), value, interpolation?:"linear"|"bezier"|"hold"|"easeIn"|"easeOut"}, keyframe.remove {clip, effect, param, seconds}. Use action "commands" with a filter to read any command's exact params. Look at the result with action "frame" when you can see pictures.`

const MOTION_GUIDE = `EffectCraft works like After Effects. Engine commands: comp.new {name, width, height, frameRate, duration}, comp.open {comp}, comp.settings, layer.newText {text, position:[x,y], size, font, style, fill:"#hex", stroke?, strokeWidth?}, layer.newShape {kind:"rect"|"rounded"|"ellipse"|"star"|"polygon", size:[w,h], fill, stroke, position}, layer.newSolid {color, name}, layer.newNull, layer.newAdjustment, layer.newCamera {preset:"35mm"…}, layer.newLight {kind}, layer.addItem {item, time}, layer.setText {layer, text?, font?, size?, fill?, tracking?, leading?}, layer.applyTextPreset {layer, preset:"typewriter"|"fadeUpCharacters"|"bounceInWords"|"trackingIn"|"scramble"|"blurIn"|"jitter"|"dropInLines"}, layer.addTextAnimator, layer.setBlendMode {layers, mode}, layer.setParent, layer.setTrackMatte, layer.timing {layers, delta|in|out}, layer.precompose, layer.transform {layers, op:"center"|"fit"|…}, prop.set {layer, path, value, time?(layer s)}, prop.setExpression {layer, path, expression}, keys.easyEase, edit.duplicate, edit.clear. Its MCP tools as steps "tool:<name>": tool:add_keyframe {layer, path:"transform/position", keys:[{time, value}], interpolation:"easyEase"|"linear"|"hold"|…}, tool:set_property {layer, path, value, time?, expression?}, tool:add_effect {layer, effect:"Glow"|"Gaussian Blur"|id, values:{…}}, tool:get_layer {layer} (property paths), tool:run_script {code} — JavaScript with the After Effects object model (app.project.items.addComp, comp.layers.addText, layer.property("ADBE Transform Group").property("ADBE Position").setValueAtTime(t, v)…), tool:batch {steps:[{command, params}], label} (one undo step), tool:undo / tool:redo. Property paths: transform/anchor, transform/position, transform/scale, transform/rotation, transform/opacity, text/sourceText, effects/#1/<param>. Render with action "render" (place: true drops it with transparency onto the Edit timeline).`

export const tools: AppTool[] = [
  {
    spec: {
      name: 'film_edit',
      group: 'studio',
      description: `Edit a Studio timeline with FilmCraft — the professional editor behind the Studio's Edit tab (Premiere-style: tracks V1…/A1…, clips, transitions, effects with keyframes, Lumetri colour, titles and motion graphics templates, captions, transcripts, Essential Sound, mixing, markers). Actions: "inspect" (the sequence: tracks, clips with ids and times, effects, transitions, captions, markers; detail: true adds every effect parameter), "commands" (the engine's commands with their exact parameters; filter narrows), "effects" (every effect / transition with its parameters; kind narrows: Video, Audio, VideoTransition, AudioTransition), "run" (steps: [{id, params}] in order, each one undo step), "frame" (the picture at seconds — look at your edit), "keys" (a clip's keyframes), "export" (render to the library: format h264|hevc|prores|gif|wav…, preset, crf, range, captions burned in by default), "undo" / "redo". ${FILM_GUIDE}`,
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['inspect', 'commands', 'effects', 'run', 'frame', 'keys', 'export', 'undo', 'redo'] },
          timeline: { type: 'string', description: 'Timeline id or name (default: the one open in the Studio).' },
          steps: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, params: { type: 'object' } }, required: ['id'] }, description: 'For run.' },
          filter: { type: 'string', description: 'commands: only ids / labels containing this.' },
          kind: { type: 'string', description: 'effects: Video | Audio | VideoTransition | AudioTransition.' },
          seconds: { type: 'number', description: 'frame: the time to look at.' },
          clip: { type: 'number', description: 'keys: the clip id.' },
          detail: { type: 'boolean' },
          format: { type: 'string' },
          preset: { type: 'string' },
          crf: { type: 'number' },
          start: { type: 'number' },
          end: { type: 'number' },
          name: { type: 'string' },
          burn_captions: { type: 'boolean' }
        },
        required: ['action']
      }
    },
    generativeCall: () => false,
    ui: { running: 'Editing in FilmCraft', done: 'Edited in FilmCraft', icon: Clapperboard, detail: 'action' },
    run: async (args, ctx: AppToolContext) => {
      try {
        const action = str(args.action)
        if (action === 'commands') {
          const list = await invoke('film:commands', str(args.filter) || undefined)
          return ok({ count: list.length, commands: list.slice(0, 120).map((c) => ({ id: c.id, label: c.label, ...(c.menu?.length ? { menu: c.menu.join(' › ') } : {}), ...(c.params && c.params !== '{}' ? { params: c.params } : {}), ...(c.shortcut ? { shortcut: c.shortcut } : {}) })), ...(list.length > 120 ? { note: `${list.length - 120} more — narrow with filter.` } : {}) })
        }
        if (action === 'effects') {
          const list = await invoke('film:effects', str(args.kind) || undefined)
          const live = list.filter((e) => !/(^|\/)(Legacy|Obsolete)(\/|$)/.test(e.path ?? ''))
          return ok({ count: live.length, effects: live.map((e) => ({ id: e.id, name: e.name, kind: e.kind, folder: e.path, params: e.paramInfo?.map((p) => `${p.id}:${p.type}${p.min !== undefined ? `[${p.min}..${p.max}]` : ''}${p.options ? `(${p.options.slice(0, 8).join('|')})` : ''}`) })) })
        }
        const id = await timelineOf(args)
        if (typeof id !== 'string') return id
        if (action === 'inspect') return ok(describeFilm(await invoke('film:open', id), bool(args.detail)))
        if (action === 'run') {
          const st = steps(args.steps)
          if (!st.length) return fail('steps: [{id, params}] — engine command ids (see action "commands").')
          const r = await invoke('film:run', id, st)
          return ok({ ran: st.length - r.errors.length, ...(r.errors.length ? { errors: r.errors } : {}), results: r.results.map((x) => (x === undefined ? null : x)), sequence: describeFilm(r.doc, false) })
        }
        if (action === 'undo' || action === 'redo') {
          const r = await invoke('film:run', id, [{ id: action === 'undo' ? 'edit.undo' : 'edit.redo' }])
          return ok({ undo: r.doc.undo.slice(-5), redo: r.doc.redo.slice(0, 5) })
        }
        if (action === 'frame') {
          const t = num(args.seconds, 0, 1e6, 0)
          const bytes = await invoke('film:frame', id, t, 960)
          if (!bytes?.length) return fail('No frame there (past the end of the sequence?).')
          if (!ctx.vision) return ok({ seconds: t, note: 'This model can’t look at pictures; inspect describes the sequence instead.' })
          return ok({ seconds: t, note: 'The frame is attached.' }, { images: [{ data: b64(bytes), mimeType: 'image/png' }] })
        }
        if (action === 'keys') {
          const clip = Number(args.clip)
          if (!Number.isFinite(clip)) return fail('keys needs clip (a clip id from inspect).')
          const doc = await invoke('film:doc', id)
          const c = [...doc.video, ...doc.audio].flatMap((t) => t.clips).find((x) => x.id === clip)
          const keys = await invoke('film:keys', id, clip)
          // On the timeline: start + (source − sourceIn) / speed.
          return ok({ clip, keys: Object.fromEntries(Object.entries(keys).map(([fx, params]) => [`${fx}:${c?.effects[Number(fx)]?.effect ?? ''}`, Object.fromEntries(Object.entries(params).map(([p, ks]) => [p, ks.map((k) => ({ at: c ? r2(c.start + (k.media - c.sourceIn) / (c.speed || 1)) : r2(k.media), value: k.value, interp: k.interp }))]))])) })
        }
        if (action === 'export') {
          const r = await invoke('film:export', id, {
            format: str(args.format) || undefined,
            preset: str(args.preset) || undefined,
            ...(args.crf !== undefined ? { crf: num(args.crf, 0, 51, 18) } : {}),
            ...(args.start !== undefined ? { start: num(args.start, 0, 1e6, 0) } : {}),
            ...(args.end !== undefined ? { end: num(args.end, 0, 1e6, 0) } : {}),
            burnCaptions: bool(args.burn_captions, true),
            name: str(args.name) || undefined
          })
          return ok({ exported: assetInfo(r.assetId) })
        }
        return fail('action: inspect | commands | effects | run | frame | keys | export | undo | redo')
      } catch (err) {
        return failed(err)
      }
    }
  },
  {
    spec: {
      name: 'motion_edit',
      group: 'studio',
      description: `Make motion graphics and effects for a Studio timeline with EffectCraft — the After Effects-style compositor behind the Studio's Effects tab (compositions, text / shape / solid / null / camera / light layers, keyframes with easing, expressions, effects, text animation presets, masks, parenting, track mattes, 3D). Actions: "inspect" (the motion project: compositions and the active one's layers), "layer" (a layer's property tree with paths, values and keys), "effects" (EffectCraft's effects), "run" (steps: [{id, params}] — engine commands or "tool:<name>" MCP tools), "script" (code: After Effects-style JavaScript), "frame" (the composition at seconds — look at it), "render" (into the library: format prores (4444, alpha) | webm (alpha) | h264 | hevc | gif; place: true puts it on the Edit timeline at "at" seconds, above the picture). ${MOTION_GUIDE}`,
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['inspect', 'layer', 'effects', 'run', 'script', 'frame', 'render'] },
          timeline: { type: 'string', description: 'Timeline id or name (default: the one open in the Studio).' },
          steps: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, params: { type: 'object' } }, required: ['id'] } },
          layer: { type: 'number' },
          code: { type: 'string' },
          seconds: { type: 'number' },
          comp: { type: 'number' },
          format: { type: 'string', enum: ['prores', 'webm', 'h264', 'hevc', 'gif'] },
          alpha: { type: 'boolean' },
          place: { type: 'boolean' },
          at: { type: 'number' },
          name: { type: 'string' },
          transparent: { type: 'boolean', description: 'frame: on a transparency grid.' }
        },
        required: ['action']
      }
    },
    generativeCall: () => false,
    ui: { running: 'Animating in EffectCraft', done: 'Animated in EffectCraft', icon: Wand2, detail: 'action' },
    run: async (args, ctx: AppToolContext) => {
      try {
        const action = str(args.action)
        const id = await timelineOf(args)
        if (typeof id !== 'string') return id
        if (action === 'inspect') return ok(describeMotion(await invoke('motion:open', id)))
        if (action === 'effects') {
          const list = await invoke('motion:effects', id)
          return ok({ count: list.length, effects: list.map((e) => ({ id: e.id, name: e.name, category: e.category, params: e.params?.map((p) => `${p.id}:${p.type}`) })) })
        }
        if (action === 'layer') {
          const layer = Number(args.layer)
          if (!Number.isFinite(layer)) return fail('layer needs a layer id (from inspect).')
          const t = await invoke('motion:layer', id, layer, args.seconds !== undefined ? { time: num(args.seconds, 0, 1e6, 0) } : {})
          return ok({ layer: t.id, name: t.name, properties: trimTree(t.properties) })
        }
        if (action === 'run' || action === 'script') {
          const st = action === 'script' ? [{ id: 'tool:run_script', params: { code: str(args.code), name: 'agent' } }] : steps(args.steps)
          if (!st.length || (action === 'script' && !str(args.code).trim())) return fail(action === 'script' ? 'script needs code.' : 'steps: [{id, params}].')
          const r = await invoke('motion:run', id, st)
          return ok({ ran: st.length - r.errors.length, ...(r.errors.length ? { errors: r.errors } : {}), results: r.results.map((x) => (x === undefined ? null : x)), project: describeMotion(r.doc) })
        }
        if (action === 'frame') {
          const t = num(args.seconds, 0, 1e6, 0)
          const bytes = await invoke('motion:frame', id, t, 960, { ...(args.comp !== undefined ? { comp: Number(args.comp) } : {}), transparent: bool(args.transparent) })
          if (!bytes?.length) return fail('No frame (no composition open?).')
          if (!ctx.vision) return ok({ seconds: t, note: 'This model can’t look at pictures; inspect / layer describe the composition.' })
          return ok({ seconds: t, note: 'The frame is attached.' }, { images: [{ data: b64(bytes), mimeType: 'image/png' }] })
        }
        if (action === 'render') {
          const r = await invoke('motion:render', id, {
            ...(args.comp !== undefined ? { comp: Number(args.comp) } : {}),
            format: (str(args.format) || 'prores') as 'prores',
            ...(args.alpha !== undefined ? { alpha: bool(args.alpha) } : {}),
            place: bool(args.place),
            at: num(args.at, 0, 1e6, 0),
            name: str(args.name) || undefined
          })
          return ok({ rendered: assetInfo(r.assetId), ...(bool(args.place) ? { placed: 'On the Edit timeline, on a new track above the picture.' } : {}) })
        }
        return fail('action: inspect | layer | effects | run | script | frame | render')
      } catch (err) {
        return failed(err)
      }
    }
  }
]

export function guide(): string {
  return 'Studio editing: film_edit edits a timeline in FilmCraft (the Edit tab — cuts, trims, transitions, effects and keyframes, Lumetri colour, titles, captions, sound, export) and motion_edit builds motion graphics in EffectCraft (the Effects tab — compositions, animated text and shapes, effects; render with place: true to drop it on the Edit timeline). Inspect first, edit in small batches, look at a frame to check (vision models), keep the user’s cut intact unless asked.'
}

