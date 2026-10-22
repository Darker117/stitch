// App tools: library — find pictures, clips and sounds (the Assets page's search and filters), read what an item is
// and how it was made, look at it (vision models: the picture, or frames of a clip), show it to the user, rename it,
// delete it the way the Assets page does (items still in use only leave the library), and download it onto the
// user's device.
import { Download, Eye, FolderSearch, Info, PencilLine, Search, Trash2 } from 'lucide-react'
import type { AppToolImage } from '@shared/agents'
import type { Asset, CollectionName, ID } from '@shared/types'
import { invoke } from '@/lib/api'
import { isPhone } from '@/lib/platform'
import { db } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { asset, assetInfo, fail, findCharacter, list, lookup, num, ok, str } from '../helpers'
import type { AppTool } from '../types'
import { ago, clip, need, pictureData } from './media-util'
import { showAsset } from './asset-viewer'

const KINDS = ['image', 'video', 'audio'] as const
const SOURCES = ['generated', 'imported', 'edited', 'voice'] as const
const FROM = ['chat', 'generate', 'adventure', 'scenario', 'character', 'flow', 'studio', 'timeline', 'music', 'daw', 'production'] as const

/** Where an origin points, and the field that names it. */
const ORIGIN_DOC: Partial<Record<NonNullable<Asset['origin']>['type'], [CollectionName, string]>> = {
  chat: ['chats', 'title'],
  adventure: ['adventures', 'title'],
  scenario: ['scenarios', 'title'],
  character: ['characters', 'name'],
  timeline: ['timelines', 'name'],
  music: ['songs', 'title'],
  daw: ['dawProjects', 'name'],
  flow: ['flows', 'name'],
  production: ['productions', 'title']
}

async function originName(o: Asset['origin']): Promise<string | undefined> {
  const where = o && ORIGIN_DOC[o.type]
  if (!o || !where) return undefined
  const doc = (db.get(where[0], o.id) ?? (await invoke('db:get', where[0], o.id).catch(() => null))) as Record<string, unknown> | null | undefined
  return doc ? str(doc[where[1]]) || undefined : undefined
}

/** How it was made, without bulky values (dialogue lines, voice docs…). */
function paramsBrief(p: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!p) return undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(p)) {
    if (k === 'prompt' || v === undefined || v === null || v === '') continue
    if (typeof v === 'string') out[k] = clip(v, 200)
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v
    else if (Array.isArray(v) && v.length <= 6 && v.every((x) => typeof x !== 'object' || (x && 'name' in x))) out[k] = v.map((x) => (typeof x === 'object' && x ? (x as { name: string }).name : x))
    if (Object.keys(out).length >= 24) break
  }
  return Object.keys(out).length ? out : undefined
}

const searchLibrary: AppTool = {
  spec: {
    name: 'search_library',
    group: 'library',
    core: true,
    description: 'Find pictures, clips and sounds in the user’s library, newest first: by words in the name or prompt, kind, character, project, where it came from.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words in the name or prompt.' },
        kind: { type: 'string', enum: [...KINDS] },
        character: { type: 'string', description: 'A saved character it shows.' },
        project: { type: 'string', description: 'Project name or id.' },
        source: { type: 'string', enum: [...SOURCES] },
        from: { type: 'string', enum: [...FROM], description: 'Made in: a chat, Generate, a story, a character sheet, the music studio…' },
        favorite: { type: 'boolean' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 12.' },
        offset: { type: 'integer', minimum: 0 }
      }
    }
  },
  ui: { running: 'Searching the library', done: 'Searched the library', icon: Search, detail: 'query' },
  async run(args, ctx) {
    await need('assets', 'characters', 'projects')
    const words = str(args.query).toLowerCase().split(/\s+/).filter(Boolean)
    const kind = KINDS.find((k) => k === args.kind)
    const source = SOURCES.find((s) => s === args.source)
    const from = FROM.find((f) => f === args.from)
    let characterId: ID | undefined
    if (str(args.character).trim()) {
      characterId = findCharacter(args.character)?.id
      if (!characterId) return fail(`No saved character “${str(args.character)}”.`)
    }
    let projectId: ID | undefined
    if (str(args.project).trim()) {
      projectId = lookup(db.all('projects'), args.project, (p) => p.name)?.id
      if (!projectId) return fail(`No project “${str(args.project)}”.`)
    }
    const names = new Map(db.all('characters').map((c) => [c.id, c.name.toLowerCase()]))
    const hits = db
      .all('assets')
      .filter(
        (a) =>
          !a.hidden &&
          (!kind || a.kind === kind) &&
          (!source || a.source === source) &&
          (!from || a.origin?.type === from) &&
          (!characterId || a.characterIds?.includes(characterId)) &&
          (!projectId || a.projectId === projectId) &&
          (args.favorite !== true || a.favorite) &&
          !a.tags?.includes('voice-preview')
      )
      .filter((a) => {
        if (!words.length) return true
        const hay = [a.name, a.prompt, ...(a.tags ?? []), ...(a.characterIds ?? []).map((id) => names.get(id) ?? '')].join(' ').toLowerCase()
        return words.every((w) => hay.includes(w))
      })
      .sort((a, b) => b.createdAt - a.createdAt)
    const limit = Math.round(num(args.limit, 1, 50, ctx.voice ? 5 : 12))
    const offset = Math.round(num(args.offset, 0, 1e6, 0))
    const page = hits.slice(offset, offset + limit)
    return ok({
      total: hits.length,
      items: page.map((a) => ({ ...assetInfo(a.id), ...(ctx.voice ? {} : { prompt: clip(a.prompt, 140) }), made: ago(a.createdAt) })),
      ...(hits.length > offset + limit ? { more: `${hits.length - offset - limit} more — pass offset ${offset + limit}` } : {})
    })
  }
}

const getAsset: AppTool = {
  spec: {
    name: 'get_asset',
    group: 'library',
    description: 'Everything about one library item: prompt, model and settings it was made with, where it came from, characters, size or length, and what still uses it.',
    parameters: { type: 'object', properties: { asset_id: { type: 'string' } }, required: ['asset_id'] }
  },
  ui: { running: 'Reading the item', done: 'Read the item', icon: Info },
  async run(args) {
    await need('assets', 'characters', 'projects')
    const a = asset(args.asset_id)
    if (!a) return fail(`No library item ${str(args.asset_id)}.`)
    const recipe = a.recipeId ? useGen.getState().recipes.find((r) => r.id === a.recipeId) : undefined
    const uses = (await invoke('assets:usage', [a.id]).catch(() => ({}) as Record<ID, { label: string }[]>))[a.id]
    return ok(
      {
        ...assetInfo(a.id),
        made: new Date(a.createdAt).toISOString(),
        source: a.source,
        prompt: clip(a.prompt, 1500),
        model: recipe?.name ?? a.recipeId,
        settings: paramsBrief(a.params),
        from: a.origin ? { type: a.origin.type, id: a.origin.id, name: await originName(a.origin), ...(a.origin.sub ? { part: a.origin.sub } : {}) } : undefined,
        characters: a.characterIds?.map((id) => db.get('characters', id)?.name ?? id),
        project: a.projectId ? (db.get('projects', a.projectId)?.name ?? a.projectId) : undefined,
        tags: a.tags?.length ? a.tags : undefined,
        favorite: a.favorite || undefined,
        hidden: a.hidden ? 'Removed from the library but still in use' : undefined,
        usedBy: uses?.map((u) => u.label),
        path: a.path
      },
      { assets: [a.id] }
    )
  }
}

const viewAsset: AppTool = {
  spec: {
    name: 'view_asset',
    group: 'library',
    vision: true,
    description: 'Look at a library item: a picture, or frames from a clip (spread over it, or at one time).',
    parameters: {
      type: 'object',
      properties: {
        asset_id: { type: 'string' },
        frames: { type: 'integer', minimum: 1, maximum: 8, description: 'Clips: how many frames (default 4).' },
        at: { type: 'number', description: 'Clips: one frame at this second instead.' }
      },
      required: ['asset_id']
    }
  },
  ui: { running: 'Looking', done: 'Looked', icon: Eye },
  async run(args) {
    await need('assets')
    const a = asset(args.asset_id)
    if (!a) return fail(`No library item ${str(args.asset_id)}.`)
    if (a.kind === 'audio') return fail('That’s a sound — there’s nothing to look at. get_asset tells what it is.')
    if (a.kind === 'image') {
      const p = await pictureData(a.path)
      const image: AppToolImage = { data: p.data, mimeType: p.mimeType, path: a.path }
      return { ...ok({ ...assetInfo(a.id), shown: `${p.width}×${p.height}` }), images: [image], assets: [a.id] }
    }
    // A clip: exact frames from ffmpeg (cached PNGs), else its poster.
    const length = a.duration ?? 0
    const n = Math.round(num(args.frames, 1, 8, 4))
    const at = Number(args.at)
    const times: number[] =
      args.at !== undefined && Number.isFinite(at) ? [Math.max(0, Math.min(length || at, at))] : Array.from({ length: n }, (_, i) => Math.round(((length || 1) * (i + 0.5) * 100) / n) / 100)
    const images: AppToolImage[] = []
    const shown: number[] = []
    for (const t of times) {
      try {
        const f = await invoke('editor:frameAt', a.id, t)
        const p = await pictureData(f.path, 768)
        images.push({ data: p.data, mimeType: p.mimeType, path: f.path })
        shown.push(Math.round(f.time * 100) / 100)
      } catch {
        /* this frame couldn't be read: the others (or the poster) still show */
      }
    }
    if (!images.length && a.thumbPath) {
      const p = await pictureData(a.thumbPath, 768)
      images.push({ data: p.data, mimeType: p.mimeType, path: a.thumbPath })
    }
    if (!images.length) return fail('Couldn’t read frames from this clip.')
    return { ...ok({ ...assetInfo(a.id), frames: shown.length ? shown.map((t) => `${t}s`) : ['poster'] }), images, assets: [a.id] }
  }
}

const openAsset: AppTool = {
  spec: {
    name: 'open_asset',
    group: 'library',
    description: 'Show a library item to the user full screen (plays clips and sounds). in_folder: show its file in the file explorer instead (PC only).',
    parameters: {
      type: 'object',
      properties: { asset_id: { type: 'string' }, in_folder: { type: 'boolean' } },
      required: ['asset_id']
    }
  },
  ui: { running: 'Opening', done: 'Opened', icon: FolderSearch },
  async run(args) {
    await need('assets')
    const a = asset(args.asset_id)
    if (!a) return fail(`No library item ${str(args.asset_id)}.`)
    if (args.in_folder === true) {
      if (isPhone) return fail('The file explorer is on the PC — open it there, or show it here without in_folder.')
      await invoke('sys:showInFolder', a.path)
      return ok({ shown: 'in the file explorer', ...assetInfo(a.id) }, { assets: [a.id] })
    }
    if (!showAsset(a.id)) return fail('There’s no window to show it in.')
    return ok({ shown: 'full screen', ...assetInfo(a.id) }, { assets: [a.id] })
  }
}

const renameAsset: AppTool = {
  spec: {
    name: 'rename_asset',
    group: 'library',
    description: 'Rename a library item.',
    parameters: { type: 'object', properties: { asset_id: { type: 'string' }, name: { type: 'string' } }, required: ['asset_id', 'name'] }
  },
  ui: { running: 'Renaming', done: 'Renamed', icon: PencilLine, detail: 'name' },
  async run(args) {
    await need('assets')
    const a = asset(args.asset_id)
    if (!a) return fail(`No library item ${str(args.asset_id)}.`)
    const name = str(args.name).replace(/\s+/g, ' ').trim().slice(0, 120)
    if (!name) return fail('Give a name.')
    await db.patch('assets', a.id, { name })
    return ok({ id: a.id, was: a.name, name }, { assets: [a.id] })
  }
}

const deleteAssets: AppTool = {
  spec: {
    name: 'delete_assets',
    group: 'library',
    destructive: true,
    description:
      'Delete library items, like the Assets page: they move to the Trash (restorable with the trash tool; their files are deleted when the Trash lets them go). Items still in use (an avatar, a character’s sheet or voice, a cover…) keep working where they’re used. keep_files: only remove them from the library (the files stay on disk for good).',
    parameters: {
      type: 'object',
      properties: {
        asset_ids: { type: 'array', items: { type: 'string' } },
        keep_files: { type: 'boolean', description: 'Leave the files on disk for good (default: deleted when the Trash lets them go).' }
      },
      required: ['asset_ids']
    }
  },
  ui: { running: 'Deleting', done: 'Deleted', icon: Trash2 },
  async run(args) {
    await need('assets')
    const ids = [...new Set(list(args.asset_ids))]
    const found = ids.filter((id) => asset(id))
    const unknown = ids.filter((id) => !found.includes(id))
    if (!found.length) return fail(unknown.length ? `No library items ${unknown.join(', ')}.` : 'Give the items to delete (asset_ids).')
    const uses = await invoke('assets:usage', found).catch(() => ({}) as Record<ID, { label: string }[]>)
    const files = args.keep_files !== true
    const res = await invoke('assets:deleteMany', found, files)
    return ok({
      [files ? 'moved_to_trash' : 'removedFromLibrary']: res.deleted,
      ...(res.kept ? { stillWorkingWhereUsed: Object.entries(uses).map(([id, u]) => ({ id, usedBy: u.map((x) => x.label) })) } : {}),
      restore: 'trash { action: "restore", ids: [...] } puts them back',
      ...(unknown.length ? { notFound: unknown } : {})
    })
  }
}

const downloadAssetsTool: AppTool = {
  spec: {
    name: 'download_assets',
    group: 'library',
    description:
      'Download library items onto the device the user is on (the Download button): on the PC a save dialog asks where (a folder for several); on the phone they go into its own gallery (Pictures / Movies / Music › Stitch).',
    parameters: { type: 'object', properties: { asset_ids: { type: 'array', items: { type: 'string' } } }, required: ['asset_ids'] }
  },
  ui: { running: 'Downloading', done: 'Downloaded', icon: Download },
  async run(args) {
    await need('assets')
    const found = [...new Set(list(args.asset_ids))].map((id) => asset(id)).filter((a): a is Asset => !!a)
    if (!found.length) return fail('Give the library items to download (asset_ids).')
    const res = await invoke('sys:download', found.map((a) => ({ path: a.path, name: a.name })))
    if (!res) return ok({ cancelled: 'The user closed the save dialog.' })
    if (!res.saved) return fail(res.failed[0]?.error ?? 'Nothing was downloaded.')
    return ok({ saved: res.saved, where: res.where, ...(res.failed.length ? { failed: res.failed } : {}) }, { assets: found.map((a) => a.id) })
  }
}

export function guide(): string {
  return '- Library items are referenced by asset id (tool results and search_library give them). get_asset tells how something was made; open_asset shows it to the user; download_assets saves copies on their device.'
}

const importFilesTool: AppTool = {
  spec: {
    name: 'import_files',
    group: 'library',
    description:
      'Bring pictures, clips or sounds from files on this PC into the library (copied in, like Assets → Import) — e.g. files an agent made in a workspace. Absolute paths; optionally into a project. Returns the new asset ids for other tools.',
    parameters: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Absolute file paths (images, videos, audio).' },
        project: { type: 'string', description: 'Project id or name to add them to.' }
      },
      required: ['paths']
    }
  },
  ui: { running: 'Importing files', done: 'Imported files', icon: Download },
  async run(args) {
    if (isPhone) return fail('Importing by path works on the PC; on the phone the user picks files with the + button.')
    const paths = list(args.paths).filter((p) => /^([a-zA-Z]:[\\/]|\\\\|\/)/.test(p))
    if (!paths.length) return fail('Give absolute file paths.')
    await need('projects')
    const pn = str(args.project).trim().toLowerCase()
    const project = pn ? (db.get('projects', str(args.project)) ?? db.all('projects').find((p) => p.name.toLowerCase().includes(pn))) : undefined
    if (pn && !project) return fail(`No project "${str(args.project)}".`)
    const made = await invoke('assets:import', paths, project ? { projectId: project.id } : undefined)
    return ok({ imported: made.map((a) => assetInfo(a.id)), ...(made.length < paths.length ? { skipped: paths.length - made.length } : {}) }, { assets: made.map((a) => a.id) })
  }
}

export const tools: AppTool[] = [searchLibrary, getAsset, viewAsset, openAsset, renameAsset, deleteAssets, downloadAssetsTool, importFilesTool]
