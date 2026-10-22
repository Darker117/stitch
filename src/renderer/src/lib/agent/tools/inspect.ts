// App tools: picture checks for any agent — a model that can see (Settings → Images → Picture checks) looks at a picture
// or clip in detail before it's used: each hand's fingers, faces, who is in it, outfits against the characters' sheets,
// the place, text, the art style, framing, artifacts; clips frame by frame (cuts, morphing, drifting faces, moving lips
// in a silent shot, motion that never happens). The calling agent doesn't need to see: the checker does. The Director
// checks its own renders by itself (`features/studio/director/qa.ts`).
import { ScanEye } from 'lucide-react'
import type { InspectKind, InspectSpec } from '@shared/inspect'
import { faceHidden, repairInstruction } from '@shared/inspect'
import type { Character } from '@shared/types'
import { characterRefs } from '@/lib/characters'
import { inspectClip, inspectLlm, inspectModelName, inspectPicture, noteVerdict, type InspectRef } from '@/lib/inspect'
import { db, loadCollection } from '@/stores/db'
import { bool, fail, failed, list, ok, str } from '../helpers'
import type { AppTool } from '../types'

const KINDS: InspectKind[] = ['picture', 'keyframe', 'endframe', 'clip', 'sheet', 'place', 'prop']

function characterBy(ref: string): Character | undefined {
  const r = ref.trim()
  if (!r) return undefined
  const n = r.toLowerCase()
  return db.get('characters', r) ?? db.all('characters').find((c) => c.name.toLowerCase() === n) ?? db.all('characters').find((c) => c.name.toLowerCase().includes(n))
}

const inspectTool: AppTool = {
  spec: {
    name: 'inspect_picture',
    group: 'library',
    description:
      'Check a picture or clip in detail before using it, with a model that can see (it works whether or not you can see): every visible hand’s fingers, faces, who is in it and who shouldn’t be, each character against their sheet (hair, eyes, every outfit piece and its side, a mask that must stay on), props and their count, the place and inside / outside, text (garbled, or exactly what it must read), the art style (no 3D drift), framing and artifacts; clips frame by frame for cuts, morphing, drifting faces, moving lips in a silent shot and missing motion. Returns pass, a 0–10 score, every problem (where, how to fix) and, when it fails, a repair instruction for edit_image.',
    parameters: {
      type: 'object',
      properties: {
        asset_id: { type: 'string', description: 'The picture or clip.' },
        should_show: { type: 'string', description: 'What it must show — the prompt or the shot, in words.' },
        characters: { type: 'array', items: { type: 'string' }, description: 'Characters in it (names or ids): each is checked against their own sheet.' },
        people: { type: 'number', description: 'Exactly this many people in it (0 = nobody).' },
        text: { type: 'string', description: 'The exact words it must read, or "none" when it should have no text.' },
        style: { type: 'string', description: 'The look it must be in (e.g. "2D anime, cel shading").' },
        kind: { type: 'string', enum: KINDS, description: 'What it is (default: picture, or clip for a video).' },
        silent: { type: 'boolean', description: 'Clips: nobody speaks — any moving lips are a defect.' }
      },
      required: ['asset_id']
    }
  },
  ui: { running: 'Checking the picture', done: 'Checked the picture', icon: ScanEye, detail: 'asset_id' },
  run: async (args, ctx) => {
    try {
      await Promise.all((['assets', 'characters', 'connectors'] as const).map((n) => loadCollection(n).catch(() => {})))
      const a = db.get('assets', str(args.asset_id))
      if (!a) return fail(`No library item ${str(args.asset_id)}.`)
      if (a.kind === 'audio') return fail('That’s a sound — there’s nothing to look at.')
      const llm = inspectLlm(ctx.llm)
      if (!llm) return fail('No model that can see pictures is set up — add one (an LM Studio / Ollama vision model, or a cloud model) and pick it in Settings → Images → Picture checks.')
      const cast = list(args.characters).map(characterBy).filter((c): c is Character => !!c)
      const kind = (KINDS.includes(str(args.kind) as InspectKind) ? str(args.kind) : a.kind === 'video' ? 'clip' : 'picture') as InspectKind
      const t = str(args.text).trim()
      const spec: InspectSpec = {
        kind,
        brief: str(args.should_show).trim() || a.prompt || a.name,
        people: cast.map((c) => ({ name: c.name, look: c.appearance || undefined, faceHidden: faceHidden(c.appearance) })),
        ...(typeof args.people === 'number' && args.people >= 0 ? { count: { n: Math.round(args.people), scope: 'frame' as const } } : {}),
        ...(t ? { text: /^(none|no text|nothing)$/i.test(t) ? { none: true } : { exact: [t] } } : {}),
        ...(str(args.style).trim() ? { style: str(args.style).trim() } : {}),
        ...(kind === 'clip' ? { clip: { seconds: a.duration ?? 5, silent: bool(args.silent) } } : {})
      }
      const refs: InspectRef[] = cast.flatMap((c) =>
        characterRefs(c, 2)
          .map((id) => db.get('assets', id)?.path)
          .filter((p): p is string => !!p)
          .slice(0, cast.length > 2 ? 1 : 2)
          .map((path) => ({ path, what: `${c.name}’s reference`, of: { person: c.name } }))
      )
      const v = kind === 'clip' ? await inspectClip({ assetId: a.id, spec, refs, llm, signal: ctx.signal }) : await inspectPicture({ path: a.path, spec, refs, llm, signal: ctx.signal })
      await noteVerdict(a.id, v, kind)
      return ok(
        {
          pass: v.pass,
          score: v.score,
          sees: v.sees,
          problems: v.problems,
          checked_by: inspectModelName(llm),
          ...(v.pass ? {} : kind === 'clip' ? { next: 'Render the clip again with these problems named as what to avoid; check it again after.' } : { repair_instruction: repairInstruction(v, spec), next: 'Repair it with edit_image (this picture first, the repair instruction as the instruction, the characters’ references after it) or make it again with the problems as what to avoid — then check again.' })
        },
        { assets: [a.id] }
      )
    } catch (err) {
      return failed(err)
    }
  }
}

export const tools: AppTool[] = [inspectTool]

export function guide(): string {
  return '- inspect_picture: before a picture or clip goes into the next step (a keyframe into a clip, a still into a sheet), have it checked — fingers, faces, identity, who is in it, text, style, clip frames — and repair or remake what fails. You don’t need to see to use it.'
}
