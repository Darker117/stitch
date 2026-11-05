// The INFO box above a passage (`@shared/story-text`): the status box the narrator opens every reply with — TURN |
// DATE | LOCATION | TIME | WEATHER, then the player's alias, ability, health, occupation, inventory and relationships
// (the user's OOC reference). A card with its INFO header, the lines as written, field names, numbers and (asides)
// picked out in the app's own colours; it fills in as the reply streams.
import { Fragment } from 'react'
import { infoTokens, type InfoToken } from '@shared/story-text'
import { cn } from '@/lib/utils'

const TONE: Record<InfoToken['kind'], string> = {
  key: 'text-accent',
  num: 'text-accent-2',
  note: 'italic text-fg-3',
  sep: 'text-fg-3',
  text: ''
}

export function InfoBox({ text, live, className }: { text: string; live?: boolean; className?: string }): React.JSX.Element {
  const lines = text.split('\n').filter((l, i, all) => l.trim() || (i > 0 && i < all.length - 1))
  return (
    <div className={cn('mb-4 overflow-hidden rounded-2xl border border-line bg-[color-mix(in_oklab,var(--fg)_3.5%,transparent)] font-sans not-italic shadow-[inset_0_1px_0_rgb(255_255_255/0.04)]', className)} data-info-box>
      <div className="border-b border-line bg-[color-mix(in_oklab,var(--fg)_5%,transparent)] px-4 py-2.5 text-[12px] font-semibold tracking-[0.08em] text-fg uppercase">INFO</div>
      <div className="px-4 pt-3 pb-3.5 text-[13.5px] leading-relaxed text-fg [overflow-wrap:anywhere] max-md:text-[13px]">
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
      </div>
    </div>
  )
}
