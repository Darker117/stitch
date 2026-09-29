// Characters page → Chub tab: characters picked for the user, then the full Chub character search.
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { ArrowUpRight, FileUp } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { NeedsPc } from '@/components/offline'
import { useOffline } from '@/lib/offline'
import { SignInDialog } from './Account'
import { ChubBrowser } from './Browser'
import { useCardFile } from './Files'
import { AccountChip, NsfwToggle, ReachNote, useChubStatus } from './parts'
import { ChubCharacterPicks } from './Recommended'

export function ChubCharactersTab(): React.JSX.Element {
  const navigate = useNavigate()
  const status = useChubStatus()
  const offline = useOffline((s) => s.offline)
  const file = useCardFile()
  const [signIn, setSignIn] = useState(false)
  if (offline) return <NeedsPc title="Chub needs your PC" body="Browsing Chub goes through your PC — reconnect to import characters. Your own characters keep working here." />
  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center gap-2 max-md:flex-wrap">
        <p className="min-w-0 flex-1 text-[12.5px] leading-snug text-fg-2 max-md:basis-full">Save a Chub character and their avatar becomes the reference — scenes and clips keep their face in every story.</p>
        <NsfwToggle compact />
        <Button size="sm" variant="secondary" icon={<FileUp className="size-3.5" />} loading={file.reading} onClick={() => void file.pick()} className="max-md:h-9">
          Card file
        </Button>
        <Button size="sm" variant="ghost" iconRight={<ArrowUpRight className="size-3.5" />} onClick={() => navigate('/characters/chub')} className="max-md:hidden">
          Full page
        </Button>
        <AccountChip onSignIn={() => setSignIn(true)} className="max-md:h-9" />
      </div>
      <ReachNote status={status} onImportFile={() => void file.pick()} />
      <ChubCharacterPicks />
      <ChubBrowser id="characters-tab" kind="character" kinds={['character']} grid="grid-cols-4 max-md:grid-cols-2 min-[440px]:max-md:grid-cols-3" />
      <SignInDialog open={signIn} onClose={() => setSignIn(false)} />
      {file.element}
    </div>
  )
}
