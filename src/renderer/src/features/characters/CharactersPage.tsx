import { lazy, Suspense, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowRight, BookOpen, CircleCheck, Globe, Images, ImagePlus, Lock, Mic2, Sparkles, UserRound, Users, Wand2, Workflow, Zap } from 'lucide-react'
import type { Asset, Character } from '@shared/types'
import { isProfileCharacter, profileFirst } from '@shared/profile'
import { errorText, fileUrl } from '@/lib/api'
import { characterRefs, pickEditRecipe } from '@/lib/characters'
import { useCompact } from '@/lib/platform'
import { cn, timeAgo } from '@/lib/utils'
import { ease, rise, spring, stagger } from '@/lib/motion'
import { Page } from '@/components/shell/page'
import { ImageUseButton } from '@/components/image-settings'
import { AssetLightbox, DropZone, pickAndImport } from '@/components/media'
import { Button } from '@/components/ui/button'
import { Tabs } from '@/components/ui/controls'
import { Input } from '@/components/ui/input'
import { Badge, EmptyState, Spinner } from '@/components/ui/misc'
import { Dialog } from '@/components/ui/overlay'
import { useCollection, useDoc } from '@/stores/db'
import { useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { CharacterGenerations, useCharacterGenerations } from './Generations'
import { createCharacter, generateSheet } from './sheet'
import { storyOriginLabel } from '../stories/engine/story-characters'
import { ChubCharactersTab } from '../chub/CharactersTab'
import { CardDropListener, useCardFile } from '../chub/Files'
import { NsfwCharacterImg } from '@/components/nsfw'

// ComfyUI (the real one, in the page) is heavy; load it when its tab opens.
const ComfyTab = lazy(() => import('../comfyui/ComfyPage').then((m) => ({ default: m.ComfyTab })))

/** New character from a photo: reference, name, sheet detail → the sheet renders and the character page opens. */
function UploadCard(): React.JSX.Element {
  const navigate = useNavigate()
  const [ref, setRef] = useState<Asset | null>(null)
  const [name, setName] = useState('')
  const [detail, setDetail] = useState<Character['sheetDetail']>('studio')
  const [busy, setBusy] = useState(false)
  const recipes = useGen((s) => s.recipes)
  const edit = pickEditRecipe(recipes)

  const go = async (): Promise<void> => {
    if (!ref) return
    setBusy(true)
    try {
      const c = await createCharacter({ name: name || 'New character', referenceAssetId: ref.id, detail })
      const n = await generateSheet(c)
      if (n) toast.success(`Locking ${c.name}`, `${n} sheet panels queued`)
      navigate(`/characters/${c.id}`)
    } catch (err) {
      toast.error('Could not start the sheet', errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="p-4 pt-2">
      <DropZone kinds={['image']} onAssets={(a) => a[0] && setRef(a[0])} className="rounded-2xl">
        <button
          onClick={async () => {
            const [a] = await pickAndImport('image')
            if (a) setRef(a)
          }}
          className="group relative flex h-[210px] w-full flex-col max-md:h-[190px] items-center justify-center gap-3 overflow-hidden rounded-2xl border border-dashed border-line-strong bg-white/[0.02] transition hover:border-[color-mix(in_oklab,var(--accent)_50%,transparent)] hover:bg-white/[0.04]"
        >
          <AnimatePresence mode="wait">
            {ref ? (
              <motion.img key={ref.id} initial={{ opacity: 0, scale: 1.04 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.5, ease }} src={fileUrl(ref.path)} className="absolute inset-0 size-full object-contain p-2" />
            ) : (
              <motion.div key="empty" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex flex-col items-center gap-3">
                <span className="grid size-12 place-items-center rounded-full border border-line bg-white/[0.04] text-fg-2 transition group-hover:scale-105 group-hover:text-fg">
                  <ImagePlus className="size-5" />
                </span>
                <div className="text-center">
                  <div className="text-[14px] font-semibold">Upload reference image</div>
                  <div className="mt-0.5 text-[12px] text-fg-3">PNG or JPG, one clear face and outfit</div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </button>
      </DropZone>
      <div className="mt-3 grid grid-cols-[1fr_auto] gap-2">
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Character name" />
      </div>
      <div className="label-caps mt-4 mb-2">Sheet detail</div>
      <div className="grid grid-cols-[1fr_1fr_1.1fr] gap-2 max-md:grid-cols-2">
        {(
          [
            { v: 'compact', title: 'Compact', sub: '9 angles', icon: <Zap className="size-3.5" /> },
            { v: 'studio', title: 'Studio', sub: 'Angles, expressions, light', icon: <CircleCheck className="size-3.5" /> }
          ] as const
        ).map((o) => (
          <button
            key={o.v}
            onClick={() => setDetail(o.v)}
            className={cn('relative flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-colors', detail === o.v ? 'border-white/60 text-fg' : 'border-line text-fg-3 hover:text-fg-2')}
          >
            {o.icon}
            <div>
              <div className="text-[12.5px] font-semibold">{o.title}</div>
              <div className="text-[11px] opacity-75 max-md:leading-snug">{o.sub}</div>
            </div>
          </button>
        ))}
        <Button variant="primary" size="lg" className="h-auto max-md:col-span-2 max-md:h-11" disabled={!ref || !edit} loading={busy} icon={<Sparkles className="size-4" />} onClick={() => void go()}>
          Generate sheet
        </Button>
      </div>
      <ImageUseButton use="sheets" title="Sheet model & settings" className="mt-2.5" />
      {!edit && <div className="mt-3 text-[11.5px] text-warning">Needs Qwen Image 2.1 Edit or Flux 2 Klein — start ComfyUI to enable.</div>}
    </div>
  )
}

function CharacterCard({ c }: { c: Character }): React.JSX.Element {
  const navigate = useNavigate()
  const refId = characterRefs(c, 1)[0]
  const ref = useDoc('assets', refId)
  const filled = Object.keys(c.sheet).length
  return (
    <motion.button variants={rise} whileHover={{ y: -4 }} transition={spring} onClick={() => navigate(`/characters/${c.id}`)} className="group glass hairline overflow-hidden rounded-2xl text-left">
      <div className="relative aspect-[4/5] overflow-hidden bg-white/[0.03]">
        {ref ? <NsfwCharacterImg id={c.id} src={fileUrl(ref.path)} className="size-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.04]" pill /> : <UserRound className="absolute inset-0 m-auto size-10 text-fg-3" />}
        <div className="absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/80 to-transparent" />
        <div className="absolute top-2.5 left-2.5 flex gap-1.5">
          {isProfileCharacter(c) && (
            <Badge tone="accent" className="backdrop-blur">
              <UserRound className="size-2.5" /> You
            </Badge>
          )}
          {c.locked && (
            <Badge tone="accent" className="backdrop-blur">
              <Lock className="size-2.5" /> Locked
            </Badge>
          )}
          {c.voice?.sampleAssetId || c.voice?.voiceId ? (
            <Badge className="bg-black/40 backdrop-blur">
              <Mic2 className="size-2.5" /> Voice
            </Badge>
          ) : null}
        </div>
        <div className="absolute inset-x-3.5 bottom-3">
          <div className="text-[15px] font-semibold text-white">{c.name}</div>
          <div className="text-[11.5px] text-white/65">
            {filled ? (
              <>
                {filled}
                <span className="max-md:hidden"> sheet</span> {filled === 1 ? 'panel' : 'panels'}
              </>
            ) : (
              'No sheet yet'
            )}{' '}
            · {timeAgo(c.updatedAt)}
          </div>
        </div>
      </div>
    </motion.button>
  )
}

/** Characters a story made from its cards, one group per story (newest story first). */
function useStoryGroups(characters: Character[]): { own: Character[]; groups: { key: string; title: string; to?: string; list: Character[] }[] } {
  const adventures = useCollection('adventures')
  const scenarios = useCollection('scenarios')
  return useMemo(() => {
    const own: Character[] = []
    const by = new Map<string, { key: string; title: string; to?: string; list: Character[] }>()
    for (const c of characters) {
      const fs = c.fromStory
      if (!fs) {
        own.push(c)
        continue
      }
      const key = fs.adventureId ?? fs.scenarioId ?? fs.title
      const label = storyOriginLabel(c)
      const g = by.get(key) ?? { key, title: label?.title ?? fs.title, to: label?.to, list: [] }
      g.list.push(c)
      by.set(key, g)
    }
    return { own: profileFirst(own), groups: [...by.values()] }
    // The story titles come from the adventures and scenarios.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [characters, adventures, scenarios])
}

function StoryGroup({ title, to, list }: { title: string; to?: string; list: Character[] }): React.JSX.Element {
  const navigate = useNavigate()
  return (
    <motion.section variants={rise} className="mt-9 max-md:mt-7">
      <div className="mb-3 flex items-center gap-2">
        <BookOpen className="size-3.5 text-fg-3" />
        <div className="label-caps min-w-0 truncate">
          From <span className="text-fg-2 normal-case">{title}</span>
        </div>
        <span className="text-[11.5px] text-fg-3 tabular-nums">{list.length}</span>
        <div className="flex-1" />
        {to && (
          <button onClick={() => navigate(to)} className="flex items-center gap-1 text-[12px] font-semibold text-fg-2 transition hover:text-fg max-md:py-2">
            Open story <ArrowRight className="size-3.5" />
          </button>
        )}
      </div>
      <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="grid grid-cols-4 gap-4 max-md:grid-cols-2 max-md:gap-3 min-[440px]:max-md:grid-cols-3">
        {list.map((c) => (
          <CharacterCard key={c.id} c={c} />
        ))}
      </motion.div>
    </motion.section>
  )
}

/** Dashed "make one" tile at the end of the grid. */
function NewTile({ icon, label, sub, onClick }: { icon: React.ReactNode; label: string; sub: string; onClick: () => void }): React.JSX.Element {
  return (
    <motion.button
      variants={rise}
      whileHover={{ y: -4 }}
      whileTap={{ scale: 0.98 }}
      onClick={onClick}
      className="group flex aspect-[4/5] flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-line-strong px-3 text-center text-fg-3 transition hover:border-[color-mix(in_oklab,var(--accent)_50%,transparent)] hover:bg-white/[0.02] hover:text-fg-2"
    >
      <span className="grid size-10 place-items-center rounded-full border border-line bg-white/[0.03] transition-transform duration-300 group-hover:scale-105 [&>svg]:size-[18px]">{icon}</span>
      <span className="text-[12.5px] font-medium">{label}</span>
      <span className="text-[11px] leading-snug text-fg-3 max-md:hidden">{sub}</span>
    </motion.button>
  )
}

export function CharactersPage(): React.JSX.Element {
  const characters = useCollection('characters')
  const navigate = useNavigate()
  const compact = useCompact()
  const [tab, setTab] = useState<'comfyui' | 'mine' | 'gens' | 'chub'>('mine')
  const cardFile = useCardFile()
  const [lightbox, setLightbox] = useState<string | null>(null)
  const [newOpen, setNewOpen] = useState(false)
  const gens = useCharacterGenerations()
  const { own, groups } = useStoryGroups(characters)
  const genCount = useMemo(() => new Set(gens.flatMap((g) => g.items.map((a) => a.id))).size, [gens])

  const blank = async (): Promise<void> => {
    const c = await createCharacter({ name: 'New character', detail: 'studio' })
    navigate(`/characters/${c.id}`)
  }

  return (
    <Page>
      <div className="mx-auto max-w-[1180px] px-10 pt-9 pb-20 max-md:px-4 max-md:pt-5 max-md:pb-10">
        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.45, ease }} className="flex items-end gap-3 max-md:items-center max-md:gap-2">
          <div className="min-w-0 flex-1">
            <h1 className="display truncate text-[30px] max-md:text-[23px]">Characters</h1>
            <p className="mt-1.5 max-w-xl text-[13px] text-fg-2 max-md:hidden">Reference sheets, looks and voices that stay the same in every story, scene and video.</p>
          </div>
          <Button variant="secondary" icon={<Wand2 className="size-3.5" />} onClick={() => void blank()} className="max-md:hidden">
            Blank character
          </Button>
          <Button variant="primary" icon={<ImagePlus className="size-4" />} onClick={() => setNewOpen(true)} className="max-md:h-10 max-md:rounded-xl max-md:px-4">
            <span className="max-md:hidden">New from photo</span>
            <span className="md:hidden">New</span>
          </Button>
        </motion.div>

        <div className="mt-7 max-md:mt-4">
          {/* Phones: shorter labels, no icons; the strip scrolls sideways if it still doesn't fit. */}
          <div className="max-md:-mx-4 max-md:overflow-x-auto max-md:px-4 max-md:[scrollbar-width:none]!">
            <Tabs
              value={tab}
              onChange={setTab}
              className="max-md:w-max max-md:min-w-full max-md:gap-0.5 max-md:[&>button]:h-10 max-md:[&>button]:px-2"
              items={[
                { value: 'mine', label: compact ? 'Characters' : 'My characters', icon: compact ? undefined : <Users />, count: characters.length },
                { value: 'comfyui', label: 'ComfyUI', icon: compact ? undefined : <Workflow /> },
                { value: 'gens', label: 'Generations', icon: compact ? undefined : <Images />, count: genCount },
                { value: 'chub', label: 'Chub', icon: compact ? undefined : <Globe /> }
              ]}
            />
          </div>
          <div className="pt-8 max-md:pt-5">
            <AnimatePresence mode="wait">
              <motion.div key={tab} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.3, ease }}>
                {tab === 'comfyui' && (
                  <Suspense fallback={<div className="grid h-[420px] place-items-center"><Spinner className="size-12" label="Loading" /></div>}>
                    <ComfyTab />
                  </Suspense>
                )}
                {tab === 'mine' &&
                  (characters.length ? (
                    <>
                    <motion.div variants={stagger(0.04)} initial="initial" animate="animate" className="grid grid-cols-4 gap-4 max-md:grid-cols-2 max-md:gap-3 min-[440px]:max-md:grid-cols-3">
                      {own.map((c) => (
                        <CharacterCard key={c.id} c={c} />
                      ))}
                      <NewTile icon={<ImagePlus />} label="New from photo" sub="One reference → a full sheet" onClick={() => setNewOpen(true)} />
                      <NewTile icon={<Wand2 />} label="Blank character" sub="Describe them, add a reference later" onClick={() => void blank()} />
                    </motion.div>
                    {/* Characters the stories made from their cards, under their story. */}
                    <motion.div variants={stagger(0.05)} initial="initial" animate="animate">
                      {groups.map((g) => (
                        <StoryGroup key={g.key} title={g.title} to={g.to} list={g.list} />
                      ))}
                    </motion.div>
                    </>
                  ) : (
                    <EmptyState
                      icon={<Users />}
                      title="No characters yet"
                      body="Start from a photo — Stitch renders a sheet of angles, expressions and lighting from it — or start blank and build them up. Your own ComfyUI workflows (the ComfyUI tab) can paint their portraits and sheets."
                      action={
                        <div className="flex flex-wrap justify-center gap-2">
                          <Button variant="primary" icon={<ImagePlus className="size-4" />} onClick={() => setNewOpen(true)}>
                            New from photo
                          </Button>
                          <Button variant="secondary" icon={<Wand2 className="size-3.5" />} onClick={() => void blank()}>
                            Blank character
                          </Button>
                        </div>
                      }
                    />
                  ))}
                {tab === 'gens' && <CharacterGenerations onOpen={setLightbox} />}
                {tab === 'chub' && <ChubCharactersTab />}
              </motion.div>
            </AnimatePresence>
          </div>
        </div>
      </div>
      <AssetLightbox assetId={lightbox} onClose={() => setLightbox(null)} />
      <CardDropListener onFile={(p) => void cardFile.open(p)} />
      {cardFile.element}
      <Dialog open={newOpen} onOpenChange={setNewOpen} title="New character" description="Upload a reference image — the sheet renders from it and the character opens.">
        <UploadCard />
      </Dialog>
    </Page>
  )
}

