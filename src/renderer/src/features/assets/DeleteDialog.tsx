// Confirm deleting library media: it moves to the Trash (`@shared/trash`; restorable there, its files deleted when
// the Trash lets it go — or kept for good with "Remove from library"). Items still in use (profile avatar, a
// character, a cover…) keep working where they're used — the dialog says which.
import { useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ShieldCheck, Trash2 } from 'lucide-react'
import type { AssetUse } from '@shared/ipc'
import { TRASH_KEEP_DAYS } from '@shared/trash'
import type { Asset, ID } from '@shared/types'
import { invoke, thumbUrl } from '@/lib/api'
import { useCompact } from '@/lib/platform'
import { ease, spring } from '@/lib/motion'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { posterPath } from '@/components/media'
import { db } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { useToasts } from '@/stores/toast'

const ORDER: AssetUse['kind'][] = ['avatar', 'portrait', 'sheet', 'voice', 'music', 'timeline', 'canvas', 'cover', 'card', 'trash']

const PHRASE: Record<AssetUse['kind'], string> = {
  avatar: 'as avatars',
  portrait: 'as avatars',
  sheet: 'on character sheets',
  voice: 'as character voices',
  cover: 'as covers',
  card: 'on story cards',
  music: 'in your music',
  timeline: 'in your video timelines',
  canvas: 'on your canvases',
  trash: 'by things in the Trash'
}

/** "Moved 3 items to the Trash" with Undo (the documents as they were before — main lets go of their entries). */
export function trashedToast(before: Asset[], res: { deleted: number; kept: number }, files: boolean): void {
  const n = res.deleted
  if (!n) return
  const what = n === 1 ? (before[0]?.name ? `“${before[0].name}”` : '1 item') : `${n} items`
  const days = useSettings.getState().settings?.trash?.keepDays ?? TRASH_KEEP_DAYS
  useToasts.getState().push({
    title: `Moved ${what} to the Trash`,
    body: files ? (days > 0 ? `Restore from the Trash on the dock for ${days} days.` : 'Restore from the Trash on the dock.') : 'Out of your library — the files stay on disk.',
    action: before.length ? { label: 'Undo', run: () => void Promise.all(before.map((d) => db.put('assets', { ...d, trashedAt: undefined }))) } : undefined,
    ms: 8000
  })
}

function listJoin(parts: string[]): string {
  return parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

/** "2 are in use as avatars" + one line per place, counted. */
export function describeUses(uses: Record<ID, AssetUse[]>): { headline: string; lines: { label: string; count: number }[] } | null {
  const ids = Object.keys(uses)
  if (!ids.length) return null
  const kinds = new Set<AssetUse['kind']>()
  const lines = new Map<string, { label: string; count: number; rank: number }>()
  for (const id of ids) {
    // One line per asset, under the most important place it shows up.
    const use = [...uses[id]].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))[0]
    kinds.add(use.kind)
    const line = lines.get(use.label) ?? { label: use.label, count: 0, rank: ORDER.indexOf(use.kind) }
    line.count++
    lines.set(use.label, line)
  }
  const phrases = [...new Set(ORDER.filter((k) => kinds.has(k)).map((k) => PHRASE[k]))]
  const n = ids.length
  return {
    headline: `${n === 1 ? '1 is' : `${n} are`} in use ${listJoin(phrases)} — ${n === 1 ? 'it’ll' : 'they’ll'} keep working`,
    lines: [...lines.values()].sort((a, b) => a.rank - b.rank || b.count - a.count)
  }
}

export function DeleteDialog({
  ids,
  open,
  onClose,
  onDone
}: {
  ids: ID[]
  open: boolean
  onClose: () => void
  /** After deleting (`files`) or only removing from the library. */
  onDone: (res: { deleted: number; kept: number }, files: boolean) => void
}): React.JSX.Element {
  const compact = useCompact()
  const [uses, setUses] = useState<Record<ID, AssetUse[]> | null>(null)
  const [busy, setBusy] = useState<'delete' | 'remove' | null>(null)

  useEffect(() => {
    if (!open) return
    let live = true
    setUses(null)
    setBusy(null)
    invoke('assets:usage', ids)
      .then((u) => live && setUses(u))
      .catch(() => live && setUses({}))
    return () => {
      live = false
    }
  }, [open, ids])

  const info = useMemo(() => (uses ? describeUses(uses) : null), [uses])
  // A few faces from across the selection (not just the first stack's).
  const preview = useMemo(() => {
    const all = ids.map((id) => db.get('assets', id)).filter((a) => !!a && a.kind !== 'audio')
    const step = Math.max(1, Math.floor(all.length / 5))
    return all.filter((_, i) => i % step === 0).slice(0, 5)
  }, [ids])
  const n = ids.length
  const inUse = uses ? Object.keys(uses).length : 0
  const allInUse = inUse > 0 && inUse === n
  const days = useSettings((s) => s.settings?.trash?.keepDays ?? TRASH_KEEP_DAYS)

  const run = async (files: boolean): Promise<void> => {
    setBusy(files ? 'delete' : 'remove')
    try {
      const res = await invoke('assets:deleteMany', ids, files)
      onDone(res, files)
    } finally {
      setBusy(null)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && !busy && onClose()}
      title={`Move ${n} ${n === 1 ? 'item' : 'items'} to the Trash?`}
      width={460}
      footer={
        <>
          <Button variant="ghost" disabled={!!busy} loading={busy === 'remove'} onClick={() => void run(false)} className="max-md:px-2.5">
            {compact ? 'Remove from library' : 'Remove from library instead'}
          </Button>
          <div className="flex-1" />
          {!compact && (
            <Button variant="ghost" disabled={!!busy} onClick={onClose}>
              Cancel
            </Button>
          )}
          <Button variant="danger" disabled={!uses || !!busy} loading={busy === 'delete'} icon={<Trash2 className="size-3.5" />} onClick={() => void run(true)}>
            Move to Trash
          </Button>
        </>
      }
    >
      <div className="space-y-4 px-5 py-4">
        {preview.length > 0 && (
          <div className="flex items-center pl-2">
            {preview.map((a, i) => (
              <motion.img
                key={a!.id}
                src={thumbUrl(posterPath(a!), 160)}
                alt=""
                draggable={false}
                initial={{ opacity: 0, y: 8, rotate: 0 }}
                animate={{ opacity: 1, y: 0, rotate: (i - (preview.length - 1) / 2) * 4 }}
                transition={{ ...spring, delay: i * 0.04 }}
                className="-ml-2 size-14 rounded-xl object-cover shadow-[0_8px_20px_-8px_rgb(0_0_0/0.9)] ring-2 ring-[var(--panel-solid)]"
              />
            ))}
            {n > preview.length && <span className="ml-2.5 text-[12px] font-medium text-fg-3">+{n - preview.length}</span>}
          </div>
        )}
        <p className="text-[13px] leading-relaxed text-fg-2">
          {`${n === 1 ? 'It' : 'They'} leave${n === 1 ? 's' : ''} your library and wait${n === 1 ? 's' : ''} in the Trash${days > 0 ? ` for ${days} days` : ''} — restore from there. ${n === 1 ? 'Its file is' : 'Their files are'} deleted when the Trash lets ${n === 1 ? 'it' : 'them'} go${allInUse ? ', once nothing uses them' : ''}. “Remove from library” keeps the files on disk for good.`}
        </p>
        <AnimatePresence initial={false}>
          {!uses ? (
            <motion.div key="checking" exit={{ opacity: 0 }} className="flex items-center gap-2 text-[12px] text-fg-3">
              <Spinner className="size-3.5" /> Checking what uses them…
            </motion.div>
          ) : (
            info && (
              <motion.div
                key="uses"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.3, ease }}
                className="rounded-xl border border-[color-mix(in_oklab,var(--accent)_30%,transparent)] bg-[color-mix(in_oklab,var(--accent)_8%,transparent)] p-3"
              >
                <div className="flex items-start gap-2.5">
                  <ShieldCheck className="mt-px size-4 shrink-0 text-accent" />
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-semibold text-fg">{info.headline}.</div>
                    <div className="mt-0.5 text-[12px] text-fg-3">They leave your library but stay wherever they’re used, even after the Trash is emptied.</div>
                    <ul className="mt-2 space-y-1">
                      {info.lines.slice(0, 4).map((l) => (
                        <li key={l.label} className="flex items-center gap-2 text-[12px] text-fg-2">
                          <span className="size-1 shrink-0 rounded-full bg-accent" />
                          <span className="min-w-0 truncate">{l.label}</span>
                          {l.count > 1 && <span className="text-fg-3 tabular-nums">×{l.count}</span>}
                        </li>
                      ))}
                      {info.lines.length > 4 && <li className="pl-3 text-[12px] text-fg-3">and {info.lines.length - 4} more</li>}
                    </ul>
                  </div>
                </div>
              </motion.div>
            )
          )}
        </AnimatePresence>
      </div>
    </Dialog>
  )
}
