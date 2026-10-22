// App tool: the Trash (`@shared/trash`, main `services/trash.ts`) — what the user deleted (chats, stories, characters,
// library media, songs, projects, agents…) waits there by tab until it's restored, deleted for good, or its time runs
// out. Model files never go there. Deleting for good / emptying always needs the user's own yes.
import { Trash2 } from 'lucide-react'
import { TRASH_KEEP_DAYS, TRASH_TABS, expiresIn, sizeText, trashExpiry, type TrashEntry, type TrashTab } from '@shared/trash'
import { invoke } from '@/lib/api'
import { db, loadCollection } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { fail, failed, list, num, ok, str } from '../helpers'
import type { AppTool } from '../types'

const TABS = TRASH_TABS.filter((t) => t.value !== 'all').map((t) => t.value as TrashTab)

function line(e: TrashEntry, keepDays: number): Record<string, unknown> {
  return {
    id: e.id,
    tab: e.tab,
    what: e.what,
    title: e.title,
    ...(e.detail ? { detail: e.detail } : {}),
    deleted: new Date(e.deletedAt).toISOString(),
    ...(expiresIn(trashExpiry(e, keepDays)) ? { goes_for_good: expiresIn(trashExpiry(e, keepDays)) } : {}),
    ...(e.bytes ? { size: sizeText(e.bytes) } : {}),
    ...(e.reason ? { reason: e.reason } : {}),
    ...(e.by === 'app' ? { put_there_by: 'Stitch' } : {}),
    ...(e.items.length > 1 ? { holds: e.items.length } : {})
  }
}

async function entries(): Promise<TrashEntry[]> {
  await loadCollection('trash').catch(() => {})
  return db.all('trash')
}

/** Entries by id, or by title / what as the user said it ("my Mira story", "the chat about pirates"). */
function pick(all: TrashEntry[], refs: string[]): { found: TrashEntry[]; missing: string[] } {
  const found: TrashEntry[] = []
  const missing: string[] = []
  for (const r of refs) {
    const want = r.toLowerCase()
    const e =
      all.find((x) => x.id === r) ??
      all.find((x) => x.title.toLowerCase() === want) ??
      all.find((x) => x.title.toLowerCase().includes(want)) ??
      all.find((x) => `${x.what} ${x.title}`.toLowerCase().includes(want))
    if (e && !found.includes(e)) found.push(e)
    else if (!e) missing.push(r)
  }
  return { found, missing }
}

const trash: AppTool = {
  spec: {
    name: 'trash',
    group: 'library',
    core: true,
    description:
      'The Trash: what the user deleted — chats, stories (scenarios, adventures), characters, pictures / videos / audio from the library, songs, playlists, video timelines, productions, DAW projects, agents, workspaces (with their folder), skills — waits there by tab until restored, deleted for good, or its time runs out (keep_days, default 30). Model files never go there (they’re deleted at once). Deleting anything in Stitch puts it here, so "I deleted it by accident" = list + restore. list = entries ({ tab, query, limit }); restore = put back ({ ids: [id or title] }); delete_forever = gone for good ({ ids }); empty = everything in a tab or all ({ tab }); settings = { keep_days: 7 / 14 / 30 / 60 / 90, 0 = until emptied }. delete_forever and empty ALWAYS need the user’s own yes first (say what goes, then call with confirm: true), whatever the chat’s approval mode.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'restore', 'delete_forever', 'empty', 'settings'], description: 'Default list.' },
        tab: { type: 'string', enum: TABS, description: 'list / empty: only this tab.' },
        query: { type: 'string', description: 'list: words in the title or kind.' },
        ids: { type: 'array', items: { type: 'string' }, description: 'restore / delete_forever: entry ids from list (or titles).' },
        keep_days: { type: 'number', description: 'settings: days things wait before they go for good (0 = until the Trash is emptied).' },
        limit: { type: 'number', description: 'list: how many (default 30).' },
        confirm: { type: 'boolean', description: 'delete_forever / empty: only after the user said yes.' }
      }
    }
  },
  ui: { running: 'Looking in the Trash', done: 'The Trash', icon: Trash2, detail: 'action' },
  run: async (args) => {
    try {
      const action = str(args.action) || 'list'
      const keepDays = useSettings.getState().settings?.trash?.keepDays ?? TRASH_KEEP_DAYS
      const all = await entries()
      if (action === 'settings') {
        if (args.keep_days === undefined) return ok({ keep_days: keepDays, meaning: keepDays > 0 ? `Deleted things go for good after ${keepDays} days.` : 'Deleted things stay until the Trash is emptied.' })
        const d = num(args.keep_days, 0, 365, keepDays)
        await useSettings.getState().update({ trash: { keepDays: d } })
        return ok({ keep_days: d })
      }
      if (action === 'list') {
        const tab = TABS.includes(str(args.tab) as TrashTab) ? (str(args.tab) as TrashTab) : undefined
        const words = str(args.query).toLowerCase()
        const shown = all
          .filter((e) => !tab || e.tab === tab)
          .filter((e) => !words || `${e.title} ${e.what} ${e.detail ?? ''}`.toLowerCase().includes(words))
          .sort((a, b) => b.deletedAt - a.deletedAt)
        const counts = Object.fromEntries(TABS.map((t) => [t, all.filter((e) => e.tab === t).length]).filter(([, n]) => n))
        return ok({ entries: shown.slice(0, num(args.limit, 1, 200, 30)).map((e) => line(e, keepDays)), total: shown.length, by_tab: counts, keep_days: keepDays })
      }
      if (action === 'restore' || action === 'delete_forever') {
        const refs = list(args.ids)
        if (!refs.length) return fail('Which? ids (or titles) from list.')
        const { found, missing } = pick(all, refs)
        if (!found.length) return fail(`Nothing in the Trash matches ${missing.join(', ')}.`)
        if (action === 'restore') {
          const r = await invoke('trash:restore', found.map((e) => e.id))
          return ok({ restored: found.map((e) => `${e.what} “${e.title}”`), ...(r.notes.length ? { notes: r.notes } : {}), ...(r.skipped ? { already_back: r.skipped } : {}), ...(missing.length ? { not_found: missing } : {}) })
        }
        // The user's own yes, every time — this can't be undone.
        if (args.confirm !== true)
          return ok({ needs_confirmation: true, would_delete_for_good: found.map((e) => line(e, keepDays)), ask: 'Tell the user these are deleted for good and can’t be restored after; call again with confirm: true only after they say yes.' })
        const r = await invoke('trash:delete', found.map((e) => e.id))
        return ok({ deleted_for_good: r.deleted, ...(r.stillUsed ? { still_used: `${r.stillUsed} still used somewhere stay there and go once nothing uses them` } : {}), ...(missing.length ? { not_found: missing } : {}) })
      }
      if (action === 'empty') {
        const tab = TABS.includes(str(args.tab) as TrashTab) ? (str(args.tab) as TrashTab) : undefined
        const going = all.filter((e) => !tab || e.tab === tab)
        if (!going.length) return ok({ empty: tab ? `Nothing in ${tab}.` : 'The Trash is already empty.' })
        if (args.confirm !== true)
          return ok({ needs_confirmation: true, would_delete_for_good: going.length, tab: tab ?? 'all', size: sizeText(going.reduce((n, e) => n + (e.bytes || 0), 0)), ask: 'Tell the user how much goes for good (it can’t be restored after) and ask; call again with confirm: true only after they say yes.' })
        const r = await invoke('trash:empty', tab)
        return ok({ deleted_for_good: r.deleted, ...(r.stillUsed ? { still_used: r.stillUsed } : {}) })
      }
      return fail('action is list, restore, delete_forever, empty or settings.')
    } catch (err) {
      return failed(err)
    }
  }
}

export const tools: AppTool[] = [trash]

export function guide(): string {
  return '- Deleting things in Stitch puts them in the Trash (not model files). When the user lost something ("I deleted my story", "bring back that chat"), look with trash { action: "list" } and restore it.'
}
