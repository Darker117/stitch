// New story → "Start from Chub": pick a character (its scenario, greetings, prompts and lorebook become the
// story) or a lorebook (a world), from chub.ai or a card file.
import { FileUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { NeedsPc } from '@/components/offline'
import { useOffline } from '@/lib/offline'
import { ChubBrowser } from './Browser'
import { useCardFile } from './Files'
import { NsfwToggle, ReachNote, useChubStatus } from './parts'

export function StartFromChub(): React.JSX.Element {
  const status = useChubStatus()
  const offline = useOffline((s) => s.offline)
  const file = useCardFile()
  if (offline) return <NeedsPc title="Chub needs your PC" body="Browsing Chub and reading card files go through your PC — reconnect to start a story from one." />
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2 rounded-[18px] border border-line bg-white/[0.03] p-3.5 max-md:flex-wrap max-md:p-3">
        <p className="min-w-0 flex-1 text-[12.5px] leading-snug text-fg-2 max-md:basis-full">
          Open a character to start a story from their card — pick the greeting, and their avatar keeps their face in every scene. Lorebooks start a world. Have a card file already? Import it.
        </p>
        <NsfwToggle compact />
        <Button size="sm" variant="secondary" icon={<FileUp className="size-3.5" />} loading={file.reading} onClick={() => void file.pick()} className="max-md:h-9">
          Import card file
        </Button>
      </div>
      <ReachNote status={status} onImportFile={() => void file.pick()} />
      <ChubBrowser id="new-story" kind="character" kinds={['character', 'lorebook']} grid="grid-cols-[repeat(auto-fill,minmax(186px,1fr))] max-md:grid-cols-2" />
      {file.element}
    </div>
  )
}
