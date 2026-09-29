// The cast picker's "From Chub" tab: browse Chub characters (or open a card file) and bring one into the
// story through the picker's own add flow (the cast card, the optional "joins the story" line).
import { FileUp } from 'lucide-react'
import type { Character, ID } from '@shared/types'
import { Button } from '@/components/ui/button'
import { NeedsPc } from '@/components/offline'
import { errorText } from '@/lib/api'
import { useOffline } from '@/lib/offline'
import { db, loadCollection } from '@/stores/db'
import { toast } from '@/stores/toast'
import { runImport, type ChubSrc } from './actions'
import { ChubBrowser } from './Browser'
import type { DetailsContext } from './Details'
import { useCardFile } from './Files'
import { NsfwToggle, ReachNote, useChubStatus } from './parts'

async function characterDoc(id: ID): Promise<Character | undefined> {
  let c = db.get('characters', id)
  if (!c) {
    await loadCollection('characters', true)
    c = db.get('characters', id)
  }
  return c
}

/** Import a Chub character (or card file) as a Stitch character and hand it to `onPick` — reusing one already imported from the same Chub item. */
async function importCharacter(src: ChubSrc): Promise<Character | null> {
  try {
    if (src.type === 'chub') {
      await loadCollection('characters')
      const have = db.all('characters').find((c) => c.chub?.fullPath === src.item.fullPath)
      if (have) return have
    }
    const r = await runImport(src, { as: 'character' })
    if (!r.characterId) throw new Error(r.notes[0] ?? 'Chub sent no character.')
    const c = await characterDoc(r.characterId)
    if (!c) throw new Error('The character did not arrive.')
    return c
  } catch (err) {
    toast.error('Could not bring the character in', errorText(err))
    return null
  }
}

export function ChubCastTab({ onPick }: { onPick: (c: Character) => void }): React.JSX.Element {
  const status = useChubStatus()
  const offline = useOffline((s) => s.offline)
  const ctx: DetailsContext = {
    primary: {
      label: 'Add to the story',
      kinds: ['character'],
      run: async (src) => {
        const c = await importCharacter(src)
        if (c) onPick(c)
        return !!c
      }
    }
  }
  const file = useCardFile(ctx)
  if (offline) return <NeedsPc className="py-10" title="Chub needs your PC" body="Browsing Chub goes through your PC — reconnect to add a Chub character. Your own characters are in the other tab." />
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <p className="min-w-0 flex-1 text-[12px] leading-snug text-fg-3 max-md:hidden">They’re saved to your characters too, so scenes keep their face.</p>
        <NsfwToggle compact />
        <Button size="sm" variant="ghost" icon={<FileUp className="size-3.5" />} onClick={() => void file.pick()} loading={file.reading} className="max-md:h-9">
          Card file
        </Button>
      </div>
      <ReachNote status={status} onImportFile={() => void file.pick()} />
      <ChubBrowser id="cast-picker" kind="character" kinds={['character']} ctx={ctx} grid="grid-cols-4 max-md:grid-cols-2" cardSize="sm" />
      {file.element}
    </div>
  )
}
