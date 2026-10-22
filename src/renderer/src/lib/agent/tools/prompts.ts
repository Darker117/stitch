// App tool: prompts saved to use again (collection `savedPrompts` — Generate's Saved menu next to the prompt). List,
// save, use (into Generate's form, or just read back), delete (to the Trash).
import { Bookmark, RefreshCw } from 'lucide-react'
import type { GenKind, SavedPrompt } from '@shared/types'
import { db, loadCollection } from '@/stores/db'
import { savePrompt, fillGenerateWith } from '@/lib/saved-prompts'
import { canRegenerate, regenerate } from '@/lib/regenerate'
import { useSettings } from '@/stores/settings'
import { fail, failed, lookup, num, ok, str } from '../helpers'
import type { AppTool } from '../types'

const KINDS: GenKind[] = ['image', 'video', 'audio', '3d']

const line = (p: SavedPrompt): Record<string, unknown> => ({ id: p.id, kind: p.kind, ...(p.name ? { name: p.name } : {}), prompt: p.prompt, ...(p.negative ? { negative: p.negative } : {}), ...(p.recipeId ? { model: p.recipeId } : {}) })

const savedPrompts: AppTool = {
  spec: {
    name: 'saved_prompts',
    group: 'images',
    description:
      'Prompts the user saved to use again (Generate → Saved, next to the prompt), per kind of media, with their negative prompt. list = { kind, query }; save = { prompt, negative, name, kind (image default), model }; use = { id or name } — returns it and, with fill: true, puts it (and its negative) into the Generate page’s form; delete = { id or name } (to the Trash).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'save', 'use', 'delete', 'blur'], description: 'Default list. blur = { on }: blur them in the Saved menu until hovered.' },
        on: { type: 'boolean', description: 'blur: on or off.' },
        kind: { type: 'string', enum: KINDS, description: 'list / save: image, video, audio or 3d.' },
        query: { type: 'string', description: 'list: words in the name or prompt.' },
        prompt: { type: 'string', description: 'save: the prompt.' },
        negative: { type: 'string', description: 'save: its negative prompt.' },
        name: { type: 'string', description: 'save: a short name (optional). use / delete: which one, by name.' },
        model: { type: 'string', description: 'save: the recipe id it was written for (optional).' },
        id: { type: 'string', description: 'use / delete: which one.' },
        fill: { type: 'boolean', description: 'use: also put it into the Generate page’s form.' },
        limit: { type: 'number', description: 'list: how many (default 30).' }
      }
    }
  },
  ui: { running: 'Looking at saved prompts', done: 'Saved prompts', icon: Bookmark, detail: 'action' },
  run: async (args) => {
    try {
      await loadCollection('savedPrompts').catch(() => {})
      const all = db.all('savedPrompts')
      const action = str(args.action) || 'list'
      const kind = KINDS.includes(str(args.kind) as GenKind) ? (str(args.kind) as GenKind) : undefined
      if (action === 'list') {
        const words = str(args.query).toLowerCase()
        const shown = all
          .filter((p) => (!kind || p.kind === kind) && (!words || `${p.name ?? ''} ${p.prompt} ${p.negative ?? ''}`.toLowerCase().includes(words)))
          .sort((a, b) => (b.usedAt ?? b.updatedAt) - (a.usedAt ?? a.updatedAt))
        return ok({ prompts: shown.slice(0, num(args.limit, 1, 200, 30)).map(line), total: shown.length })
      }
      if (action === 'blur') {
        const on = args.on !== false
        await useSettings.getState().update({ savedPrompts: { blur: on } })
        return ok({ blurred: on })
      }
      if (action === 'save') {
        const prompt = str(args.prompt).trim()
        if (!prompt) return fail('save needs the prompt.')
        const doc = await savePrompt({ kind: kind ?? 'image', prompt, negative: str(args.negative) || undefined, name: str(args.name) || undefined, recipeId: str(args.model) || undefined })
        return ok({ saved: line(doc) })
      }
      const ref = str(args.id) || str(args.name)
      const p = lookup(all, ref, (x) => x.name ?? x.prompt)
      if (!p) return fail(ref ? `No saved prompt matches “${ref}” — list them first.` : 'Which one? id or name from list.')
      if (action === 'use') {
        if (args.fill === true) fillGenerateWith(p)
        else void db.patch('savedPrompts', p.id, { usedAt: Date.now() })
        return ok({ prompt: line(p), ...(args.fill === true ? { filled: 'It’s in the Generate page’s form.' } : {}) })
      }
      if (action === 'delete') {
        await db.remove('savedPrompts', p.id)
        return ok({ deleted: line(p), note: 'It’s in the Trash.' })
      }
      return fail('action is list, save, use or delete.')
    } catch (err) {
      return failed(err)
    }
  }
}

const regenerateTool: AppTool = {
  spec: {
    name: 'regenerate',
    group: 'images',
    generative: true,
    description:
      'Make a picture (or clip, sound, 3D model) Stitch made again with new seeds — the lightbox’s Regenerate. It lands where the first one went: a story still on its turn (a manga page is storyboarded again), a character sheet panel in its slot, a cover as the cover, a Generate render in its feed. A chain (a painting + the repaint that put the characters in) runs again from its first step.',
    parameters: { type: 'object', properties: { asset: { type: 'string', description: 'The asset id to make again.' } }, required: ['asset'] }
  },
  ui: { running: 'Making it again', done: 'Made it again', icon: RefreshCw, detail: 'asset' },
  run: async (args) => {
    try {
      await loadCollection('assets').catch(() => {})
      const a = db.get('assets', str(args.asset))
      if (!a) return fail(`No asset ${str(args.asset)}.`)
      if (!canRegenerate(a)) return fail('That wasn’t made by Stitch (or how it was made isn’t known any more) — nothing to make again.')
      const jobs = await regenerate(a)
      return ok({ queued: jobs.map((j) => j.id), note: 'It lands where the first one went when it’s done.' })
    } catch (err) {
      return failed(err)
    }
  }
}

export const tools: AppTool[] = [savedPrompts, regenerateTool]
