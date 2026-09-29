// Lorebook behaviour of a story card that came from a Tavern character book / lorebook (`StoryCard.lore`):
// on / off, always on, secondary keys and how they combine, order and case sensitivity. The story engine
// (`stories/engine/context.ts`) honours them; this is the card editor's section for them.
import { useEffect, useState } from 'react'
import { BookOpenText } from 'lucide-react'
import type { StoryCardLore } from '@shared/chub'
import { SwitchRow } from '@/components/ui/controls'
import { Input } from '@/components/ui/input'
import { Field } from '@/components/ui/misc'
import { Select } from '@/components/ui/overlay'
import { cn } from '@/lib/utils'

const LOGIC: { value: string; label: string; hint: string }[] = [
  { value: '0', label: 'And any', hint: 'A key and at least one secondary key' },
  { value: '3', label: 'And all', hint: 'A key and every secondary key' },
  { value: '1', label: 'Not all', hint: 'A key, unless every secondary key is there' },
  { value: '2', label: 'Not any', hint: 'A key, and none of the secondary keys' }
]

export function LoreSettings({ lore, onChange, className }: { lore: StoryCardLore; onChange: (l: StoryCardLore) => void; className?: string }): React.JSX.Element {
  const set = (p: Partial<StoryCardLore>): void => onChange({ ...lore, ...p })
  const [secondary, setSecondary] = useState((lore.secondary ?? []).join(', '))
  useEffect(() => setSecondary((lore.secondary ?? []).join(', ')), [lore.secondary])
  const commit = (): void => {
    const list = secondary
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    set({ secondary: list.length ? list : undefined, selective: list.length ? (lore.selective ?? true) : lore.selective })
  }
  const hasSecondary = !!lore.secondary?.length
  return (
    <div className={cn('flex flex-col gap-3.5 rounded-2xl border border-line bg-white/[0.025] p-3.5', className)}>
      <div className="label-caps flex items-center gap-1.5">
        <BookOpenText className="size-3.5" /> Lorebook entry
      </div>
      {lore.role === 'examples' && <p className="-mt-1.5 text-[11.5px] leading-snug text-fg-3">The character’s example dialogue — the AI sees it as how they talk.</p>}
      <SwitchRow label="On" help="Off: never goes into the context." checked={!lore.disabled} onChange={(v) => set({ disabled: v ? undefined : true })} />
      <SwitchRow label="Always on" help="In the context whenever there’s room, keys or not." checked={!!lore.constant} onChange={(v) => set({ constant: v || undefined })} />
      <Field label="Secondary keys" help="Comma separated. With them the card also needs these, combined as chosen.">
        <div className="flex gap-2 max-md:flex-col">
          <Input value={secondary} onChange={(e) => setSecondary(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} placeholder="None" className="min-w-0 flex-1" />
          <div className={cn('w-[150px] max-md:w-full', !hasSecondary && 'pointer-events-none opacity-45')}>
            <Select value={String(lore.logic ?? 0)} onChange={(v) => set({ logic: Number(v) as StoryCardLore['logic'] })} options={LOGIC} />
          </div>
        </div>
      </Field>
      {hasSecondary && <SwitchRow label="Secondary keys required" help="Off: the main keys alone bring the card in." checked={lore.selective !== false} onChange={(v) => set({ selective: v })} />}
      <div className="grid grid-cols-[120px_1fr] items-end gap-4 max-md:grid-cols-1">
        <Field label="Order" help="Higher comes first when room runs out.">
          <Input type="number" value={lore.order ?? ''} onChange={(e) => set({ order: e.target.value === '' ? undefined : Number(e.target.value) })} placeholder="100" />
        </Field>
        <SwitchRow label="Case sensitive" help="Keys match only with the same capitals." checked={!!lore.caseSensitive} onChange={(v) => set({ caseSensitive: v || undefined })} />
      </div>
    </div>
  )
}
