// App tools: restore points (`@shared/backups`, main `services/backups.ts`). A point is made before an agent's first
// change in each turn, after it, once a day and when asked; restoring puts back what changed (by area), undo_turn
// takes back only what one agent turn changed. Restoring and undoing always need the user's own yes.
import { History } from 'lucide-react'
import { BACKUP_AREAS, type BackupArea, type RestorePoint } from '@shared/backups'
import { invoke } from '@/lib/api'
import { useSettings } from '@/stores/settings'
import { fail, failed, list, num, ok, str } from '../helpers'
import type { AppTool } from '../types'

const when = (at: number): string => new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const pointLine = (p: RestorePoint): Record<string, unknown> => ({
  id: p.id,
  when: when(p.at),
  kind: p.kind,
  why: p.label ?? p.reason,
  ...(p.changed?.length ? { changed: p.changed } : {}),
  ...(p.pinned ? { pinned: true } : {})
})
const AREAS = BACKUP_AREAS.map((a) => a.area)

const restorePoints: AppTool = {
  spec: {
    name: 'restore_points',
    group: 'system',
    core: true,
    description:
      'Restore points — snapshots of the user’s stories, characters, chats, music, studio projects, agents, library items and settings (never API keys). One is made before an agent’s first change in each turn, after it, once a day and when asked. list = the points; create = one now ({ label }); diff = what restoring one would change; restore = put a point back ({ id, areas, remove_new }); changes = what an agent turn changed ({ chat: "this", turn: "last" }); undo_turn = take back only what that turn changed (things changed again since stay unless force); delete / pin; settings = { auto, keep_days, max_gb }. restore and undo_turn ALWAYS need the user’s own yes first (say what will change — diff / changes — then call with confirm: true), whatever the chat’s approval mode.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'diff', 'restore', 'changes', 'undo_turn', 'delete', 'pin', 'settings'], description: 'Default list.' },
        id: { type: 'string', description: 'A restore point’s id (from list).' },
        label: { type: 'string', description: 'create: a name for it.' },
        areas: { type: 'array', items: { type: 'string', enum: AREAS }, description: 'restore: only these (default everything but chats).' },
        remove_new: { type: 'boolean', description: 'restore: also delete what was made since (never chats, characters, productions, timelines, DAW projects, library items).' },
        chat: { type: 'string', description: 'changes / undo_turn: the chat id, or "this" (default).' },
        turn: { type: 'string', description: 'changes / undo_turn: the turn, or "last" (default).' },
        force: { type: 'boolean', description: 'undo_turn: also take back changes that were changed again since.' },
        pinned: { type: 'boolean', description: 'pin: keep it until deleted.' },
        auto: { type: 'boolean', description: 'settings: make points before agents change things.' },
        keep_days: { type: 'number', description: 'settings: 1–90.' },
        max_gb: { type: 'number', description: 'settings: 0.2–50.' },
        limit: { type: 'number', description: 'list: how many (default 15).' },
        confirm: { type: 'boolean', description: 'restore / undo_turn / delete: only after the user said yes.' }
      }
    }
  },
  ui: { running: 'Restore points', done: 'Restore points', icon: History, detail: 'action' },
  run: async (args, ctx) => {
    try {
      const action = str(args.action) || 'list'
      const chatId = !str(args.chat) || str(args.chat) === 'this' ? ctx.chatId : str(args.chat)
      if (action === 'list') {
        const points = await invoke('backup:list')
        const usage = await invoke('backup:usage').catch(() => undefined)
        return ok({ points: points.slice(0, num(args.limit, 1, 60, 15)).map(pointLine), total: points.length, ...(usage ? { storage_mb: Math.round(usage.bytes / 1024 ** 2) } : {}) })
      }
      if (action === 'create') {
        const p = await invoke('backup:create', str(args.label) ? { label: str(args.label) } : {})
        return ok({ created: pointLine(p) })
      }
      if (action === 'diff') {
        if (!str(args.id)) return fail('Which point? id from list.')
        const d = await invoke('backup:diff', str(args.id))
        return ok({ point: pointLine(d.point), settings: d.settings, areas: d.areas, ...(d.warnings.length ? { warnings: d.warnings } : {}) })
      }
      if (action === 'changes') {
        if (!chatId) return fail('Which chat? chat id, or call from the chat.')
        const c = await invoke('backup:turnChanges', chatId, str(args.turn) || undefined)
        return ok(c ? { turn: c.turn, documents: c.docs.slice(0, 40), settings: c.settings, ...(c.settingsConflict ? { settings_changed_since: true } : {}) } : { changes: 'none — that turn changed nothing that can be undone (or it has no restore point)' })
      }
      if (action === 'restore') {
        if (!str(args.id)) return fail('Which point? id from list.')
        const areas = list(args.areas).filter((a): a is BackupArea => AREAS.includes(a as BackupArea))
        // The user's own yes, every time — restoring rewrites their data.
        if (args.confirm !== true) {
          const d = await invoke('backup:diff', str(args.id))
          return ok({ needs_confirmation: true, would_change: { settings: d.settings, areas: d.areas.filter((a) => !areas.length || areas.includes(a.area)) }, ask: `Tell the user what restoring the point of ${when(d.point.at)} changes and ask; call again with confirm: true only after they say yes.` })
        }
        const r = await invoke('backup:restore', str(args.id), { ...(areas.length ? { areas } : {}), removeNew: args.remove_new === true, skipChats: ctx.chatId ? [ctx.chatId] : [] })
        return ok({ restored: r.restored, removed: r.removed, settings: r.settings, undo: `restore_points { action: "restore", id: "${r.before}" } puts it back as it was`, ...(r.warnings.length ? { warnings: r.warnings } : {}) })
      }
      if (action === 'undo_turn') {
        if (!chatId) return fail('Which chat? chat id, or call from the chat.')
        if (args.confirm !== true) {
          const c = await invoke('backup:turnChanges', chatId, str(args.turn) || undefined)
          if (!c) return ok({ nothing: 'that turn changed nothing that can be undone (or it has no restore point)' })
          return ok({ needs_confirmation: true, would_undo: { documents: c.docs.slice(0, 30), settings: c.settings }, ask: 'Tell the user what will be taken back and ask; call again with confirm: true only after they say yes.' })
        }
        const r = await invoke('backup:undoTurn', chatId, str(args.turn) || undefined, { force: args.force === true })
        return ok({ restored: r.restored, removed: r.removed, settings: r.settings, ...(r.warnings.length ? { warnings: r.warnings } : {}), undo: `restore_points { action: "restore", id: "${r.before}" } redoes it` })
      }
      if (action === 'delete') {
        if (!str(args.id)) return fail('Which point? id from list.')
        if (args.confirm !== true) return ok({ needs_confirmation: true, ask: 'Ask the user before deleting a restore point; call again with confirm: true.' })
        await invoke('backup:delete', str(args.id))
        return ok({ deleted: str(args.id) })
      }
      if (action === 'pin') {
        if (!str(args.id)) return fail('Which point? id from list.')
        await invoke('backup:pin', str(args.id), args.pinned !== false)
        return ok({ pinned: args.pinned !== false })
      }
      if (action === 'settings') {
        const patch: Record<string, unknown> = {}
        if (typeof args.auto === 'boolean') patch.auto = args.auto
        if (args.keep_days !== undefined) patch.keepDays = num(args.keep_days, 1, 90, 7)
        if (args.max_gb !== undefined) patch.maxGb = num(args.max_gb, 0.2, 50, 2)
        if (!Object.keys(patch).length) return ok({ backups: useSettings.getState().settings?.backups ?? { auto: true, keepDays: 7, maxGb: 2 } })
        await useSettings.getState().update({ backups: patch } as never)
        return ok({ backups: useSettings.getState().settings?.backups })
      }
      return fail('action: list, create, diff, restore, changes, undo_turn, delete, pin or settings.')
    } catch (err) {
      return failed(err)
    }
  }
}

export const tools: AppTool[] = [restorePoints]

export function guide(): string {
  return '- Every agent turn that changes something gets a restore point first. "Undo that" / "put it back" = restore_points changes (say what), then undo_turn with confirm: true after the user agrees; an older state = list → diff → restore (the user’s yes first).'
}
