// The Chub browser page: /stories/chub (scenarios & characters for stories, lorebooks, presets, stages) and
// /characters/chub (characters). `?kind=`, `?tag=`, `?author=`, `?q=` seed the filters.
import { useMemo, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { motion } from 'motion/react'
import { ArrowLeft, FileUp } from 'lucide-react'
import type { ChubKind } from '@shared/chub'
import { Page } from '@/components/shell/page'
import { Button, IconButton } from '@/components/ui/button'
import { ease } from '@/lib/motion'
import { useOffline } from '@/lib/offline'
import { SignInDialog } from './Account'
import { ChubBrowser } from './Browser'
import { CardDropListener, useCardFile } from './Files'
import { AccountChip, ChubMark, NsfwToggle, ReachNote, useChubStatus } from './parts'

const KINDS: ChubKind[] = ['character', 'lorebook', 'preset', 'stage', 'chat']

export function ChubPage(): React.JSX.Element {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const [params] = useSearchParams()
  const forCharacters = pathname.startsWith('/characters')
  const status = useChubStatus()
  const offline = useOffline((s) => s.offline)
  const [signIn, setSignIn] = useState(false)
  const file = useCardFile()
  const kindParam = params.get('kind') as ChubKind | null
  const seed = useMemo(() => {
    const tag = params.get('tag') ?? undefined
    const author = params.get('author') ?? undefined
    const query = params.get('q') ?? undefined
    const kind = kindParam && KINDS.includes(kindParam) ? kindParam : undefined
    return tag || author || query || kind ? { tag, author, ...(query ? { query } : {}), ...(kind ? { kind } : {}) } : undefined
  }, [params, kindParam])
  const back = forCharacters ? '/characters' : '/stories'

  return (
    <Page>
      <div className="mx-auto max-w-[1240px] px-8 pt-7 pb-16 max-md:px-4 max-md:pt-5 max-md:pb-10">
        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.45, ease }} className="flex items-center gap-3 max-md:flex-wrap max-md:gap-2.5">
          <IconButton label={forCharacters ? 'Back to characters' : 'Back to stories'} variant="secondary" onClick={() => navigate(back)} className="max-md:size-10">
            <ArrowLeft className="size-4" />
          </IconButton>
          <ChubMark size={38} className="max-md:hidden" />
          <div className="min-w-0 flex-1">
            <h1 className="display truncate text-[26px] max-md:text-[22px]">Chub</h1>
            <p className="truncate text-[12.5px] text-fg-2 max-md:hidden">
              {forCharacters ? 'Characters from chub.ai — save them to keep their face and voice in every story.' : 'Characters, scenarios, lorebooks and presets from chub.ai — for the stories you play and make.'}
            </p>
          </div>
          {!offline && <NsfwToggle className="max-md:order-last max-md:w-full max-md:[&>button]:flex-1 max-md:[&>button]:justify-center" />}
          {!offline && (
            <Button variant="secondary" icon={<FileUp className="size-3.5" />} onClick={() => void file.pick()} loading={file.reading} className="max-md:h-10 max-md:rounded-xl">
              <span className="max-md:hidden">Import card file</span>
              <span className="md:hidden">Import</span>
            </Button>
          )}
          {!offline && <AccountChip onSignIn={() => setSignIn(true)} className="max-md:h-10" />}
        </motion.div>
        <ReachNote status={status} onImportFile={() => void file.pick()} className="mt-5" />
        <ChubBrowser
          id={forCharacters ? 'page-characters' : 'page-stories'}
          kind={kindParam && KINDS.includes(kindParam) ? kindParam : 'character'}
          kinds={forCharacters ? ['character'] : undefined}
          seed={seed}
          className="mt-6 max-md:mt-4"
        />
      </div>
      <CardDropListener onFile={(p) => void file.open(p)} />
      <SignInDialog open={signIn} onClose={() => setSignIn(false)} />
      {file.element}
    </Page>
  )
}
