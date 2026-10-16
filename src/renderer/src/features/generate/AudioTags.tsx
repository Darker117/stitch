// The audio tag row under the script when the voice performs ElevenLabs audio tags (Eleven v3 / v4): a few tags one
// click away, every documented one in "More", each put in at the cursor — and "Add tags with AI", which has the default
// text model perform the whole script (tags added where the delivery turns, not a word changed; Undo puts it back).
import { useState } from 'react'
import { Plus, Tags, Wand2 } from 'lucide-react'
import { AUDIO_TAG_GROUPS } from '@shared/audio-tags'
import { errorText } from '@/lib/api'
import { completeWith, performScript } from '@/lib/perform'
import { toast, useToasts } from '@/stores/toast'
import { Button, Chip } from '@/components/ui/button'
import { Popover, PopoverClose } from '@/components/ui/overlay'
import { Loader } from '@/components/ui/loader'

const QUICK = ['laughs', 'whispers', 'sighs', 'excited', 'sarcastic', 'short pause']

export function AudioTagBar({ area, text, onChange }: { area: React.RefObject<HTMLTextAreaElement | null>; text: string; onChange: (text: string) => void }): React.JSX.Element {
  const [busy, setBusy] = useState(false)

  /** Put `[tag] ` in at the cursor (or where the selection starts), the cursor after it. */
  const insert = (tag: string): void => {
    const el = area.current
    const at = el ? el.selectionStart : text.length
    const before = text.slice(0, at)
    const pad = before && !/\s$/.test(before) ? ' ' : ''
    const piece = `${pad}[${tag}] `
    const next = before + piece + text.slice(at).replace(/^\s+/, '')
    onChange(next)
    requestAnimationFrame(() => {
      if (!el) return
      el.focus()
      el.setSelectionRange(at + piece.length, at + piece.length)
    })
  }

  const perform = async (): Promise<void> => {
    if (!text.trim() || busy) return
    setBusy(true)
    const original = text
    try {
      const r = await performScript(text, completeWith())
      if (!r.changed) {
        toast.info('No tags added', 'The model kept the script as it is — or changed its words, which Stitch never lets through.')
        return
      }
      onChange(r.text)
      useToasts.getState().push({ title: 'Tags added', body: 'Your words are unchanged.', tone: 'success', ms: 8000, action: { label: 'Undo', run: () => onChange(original) } })
    } catch (err) {
      toast.error('Couldn’t add tags', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5 border-t border-line px-3.5 pt-3 pb-2">
      <span className="label-caps mr-1 flex items-center gap-1.5">
        <Tags className="size-3" /> Audio tags
      </span>
      {QUICK.map((t) => (
        <Chip key={t} onClick={() => insert(t)} className="h-7 rounded-full font-mono text-[11px] max-md:h-8 max-md:px-3">
          [{t}]
        </Chip>
      ))}
      <Popover
        align="start"
        className="w-[340px] p-3"
        trigger={
          <Chip className="h-7 rounded-full max-md:h-8 max-md:px-3" aria-label="More audio tags">
            <Plus className="size-3" /> More
          </Chip>
        }
      >
        <div className="flex flex-col gap-2.5">
          {AUDIO_TAG_GROUPS.map((g) => (
            <div key={g.id} className="flex flex-col gap-1">
              <span className="label-caps">{g.label}</span>
              <div className="flex flex-wrap gap-1">
                {g.tags.map((t) => (
                  <PopoverClose key={t} asChild>
                    <Chip onClick={() => insert(t)} className="h-6.5 rounded-full font-mono text-[11px]">
                      [{t}]
                    </Chip>
                  </PopoverClose>
                ))}
              </div>
            </div>
          ))}
          <p className="text-[11px] text-fg-3">Any short description works too — “[low, gravelly voice]”, “[strong French accent]”. Put a tag right before the words it colours.</p>
        </div>
      </Popover>
      <span className="flex-1" />
      <Button size="sm" variant="ghost" icon={busy ? <Loader className="size-3.5" /> : <Wand2 className="size-3.5" />} disabled={!text.trim() || busy} onClick={() => void perform()}>
        Add tags with AI
      </Button>
    </div>
  )
}
