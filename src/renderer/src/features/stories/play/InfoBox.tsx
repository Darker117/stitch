// The INFO box above a passage (`@shared/story-text`): the status box every reply opens with — TURN | DATE | LOCATION
// | TIME | WEATHER, then the player's alias, ability, health, occupation, inventory and relationships (the user's OOC
// reference). A card with its INFO header, the lines as written, field names, numbers and (asides) picked out in the
// app's own colours; it fills in as the reply streams. `PassageInfo` = a passage's box: edited by hand (the next box
// carries the edit over), and while Stitch keeps the box, updated after the passage (Update now on the newest).
import { Fragment, useState, type ReactNode } from 'react'
import { Pencil, RefreshCw } from 'lucide-react'
import type { Adventure, StoryAction } from '@shared/types'
import { infoTokens, type InfoToken } from '@shared/story-text'
import { Button, IconButton } from '@/components/ui/button'
import { Textarea } from '@/components/ui/input'
import { Loader } from '@/components/ui/loader'
import { cn } from '@/lib/utils'
import { boxOf, editInfo, infoByStitch, lastBox, updateInfo, useInfoBusy } from '../engine/info'

const TONE: Record<InfoToken['kind'], string> = {
  key: 'text-accent',
  num: 'text-accent-2',
  note: 'italic text-fg-3',
  sep: 'text-fg-3',
  text: ''
}

function Lines({ text, live }: { text: string; live?: boolean }): React.JSX.Element {
  const lines = text.split('\n').filter((l, i, all) => l.trim() || (i > 0 && i < all.length - 1))
  return (
    <>
      {lines.map((line, i) => (
        <div key={i} className={cn(i > 0 && 'mt-1')}>
          {infoTokens(line).map((t, k) =>
            t.kind === 'text' ? (
              <Fragment key={k}>{t.text}</Fragment>
            ) : (
              <span key={k} className={TONE[t.kind]}>
                {t.text}
              </span>
            )
          )}
          {live && i === lines.length - 1 && <span className="st-caret" />}
        </div>
      ))}
      {live && !lines.length && <span className="st-caret" />}
    </>
  )
}

/** The card: its INFO header (with `tools` on the right) and its lines (or `children` in their place). */
export function InfoBox({ text, live, className, tools, dim, children }: { text: string; live?: boolean; className?: string; tools?: ReactNode; dim?: boolean; children?: ReactNode }): React.JSX.Element {
  return (
    <div
      className={cn('mb-4 overflow-hidden rounded-2xl border border-line bg-[color-mix(in_oklab,var(--fg)_3.5%,transparent)] font-sans not-italic shadow-[inset_0_1px_0_rgb(255_255_255/0.04)]', className)}
      data-info-box
    >
      <div className="flex min-h-10 items-center gap-1 border-b border-line bg-[color-mix(in_oklab,var(--fg)_5%,transparent)] py-1.5 pr-2 pl-4">
        <span className="flex-1 text-[12px] font-semibold tracking-[0.08em] text-fg uppercase">INFO</span>
        {tools}
      </div>
      <div className={cn('px-4 pt-3 pb-3.5 text-[13.5px] leading-relaxed text-fg [overflow-wrap:anywhere] transition-opacity max-md:text-[13px]', dim && 'opacity-45')}>
        {children ?? <Lines text={text} live={live} />}
      </div>
    </div>
  )
}

/**
 * A passage's box: edited by hand (pencil), and while Stitch keeps it, "Updating…" while it's written and Update now on
 * the newest passage. A newest passage still waiting for its box shows the box before it, dimmed, so nothing jumps.
 */
export function PassageInfo({ adv, action, latest }: { adv: Adventure; action: StoryAction; latest: boolean }): React.JSX.Element | null {
  const busy = useInfoBusy((s) => !!s.busy[action.id])
  const [editing, setEditing] = useState<string | null>(null)
  const box = boxOf(action).info
  const keeper = infoByStitch(adv) && action.type === 'continue'
  const waiting = !box && busy
  if (!box && !busy && editing === null) return null
  const before = waiting ? lastBox(adv.actions, adv.actions.findIndex((a) => a.id === action.id)) : undefined
  const save = (): void => {
    if (editing === null) return
    void editInfo(adv.id, action.id, editing)
    setEditing(null)
  }
  const tools =
    editing !== null ? null : (
      <>
        {busy && (
          <span className="mr-1 flex items-center gap-1.5 text-[11.5px] text-fg-3">
            <Loader size={13} /> Updating…
          </span>
        )}
        {keeper && latest && !busy && (
          <IconButton size="xs" label="Update the box from the story" onClick={() => void updateInfo(adv.id, action.id, { force: true })}>
            <RefreshCw className="size-3.5" />
          </IconButton>
        )}
        {!busy && (
          <IconButton size="xs" label="Edit the INFO box" onClick={() => setEditing(box ?? '')}>
            <Pencil className="size-3.5" />
          </IconButton>
        )}
      </>
    )
  return (
    // Its own clicks: never the passage's tap-to-edit.
    <div onClick={(e) => e.stopPropagation()}>
      <InfoBox text={box ?? before ?? ''} tools={tools} dim={waiting}>
        {editing !== null ? (
          <div className="flex flex-col gap-2">
            <Textarea
              autoFocus
              value={editing}
              onChange={(e) => setEditing(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation()
                  setEditing(null)
                } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault()
                  save()
                }
              }}
              minRows={4}
              aria-label="The INFO box"
              className="text-[13px] leading-relaxed"
            />
            <div className="flex items-center justify-end gap-2">
              <span className="mr-auto text-[11.5px] text-fg-3 max-md:hidden">The next box carries your changes over.</span>
              <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" onClick={save}>
                Save
              </Button>
            </div>
          </div>
        ) : waiting && !before ? (
          <span className="text-fg-3">Writing the box…</span>
        ) : undefined}
      </InfoBox>
    </div>
  )
}
