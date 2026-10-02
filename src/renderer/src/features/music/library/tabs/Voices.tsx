// Library → Voices: singing voices (a recording or upload used as the timbre reference). Play the sample,
// favorite, rename, delete, use one in Create; Create Voice records / uploads a new one, and a Stitch
// character's voice can be added in one click.
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'motion/react'
import { Heart, MicVocal, MoreHorizontal, Pencil, Play, Sparkles, Trash2, UserRound, Users } from 'lucide-react'
import type { MusicVoice } from '@shared/music'
import { fileUrl } from '@/lib/api'
import { cn } from '@/lib/utils'
import { rise } from '@/lib/motion'
import { db, useCollection, useDoc } from '@/stores/db'
import { toast } from '@/stores/toast'
import { EqBars, playPreview, stopPreview, usePreviewKey } from '@/components/audio'
import { Button } from '@/components/ui/button'
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { useCreateDraft } from '../../create/draft'
import { CreateVoiceDialog, VoiceArt, voiceFromCharacter, VoiceToolCard } from '../../create/voices'
import { NameDialog, openLibraryDialog } from '../dialogs'
import { CardGrid, NewCard } from './common'

export function VoicesTab(): React.JSX.Element {
  const voices = useCollection('musicVoices')
  const characters = useCollection('characters')
  const navigate = useNavigate()
  const [creating, setCreating] = useState(false)
  const [renaming, setRenaming] = useState<MusicVoice | null>(null)
  const sorted = useMemo(() => [...voices].sort((a, b) => Number(!!b.favorite) - Number(!!a.favorite) || b.updatedAt - a.updatedAt), [voices])
  const withVoice = characters.filter((c) => c.voice?.sampleAssetId && !voices.some((v) => v.characterId === c.id))
  const use = (v: MusicVoice): void => {
    const d = useCreateDraft.getState()
    d.prefill({ ...d.draft, mode: d.draft.mode === 'sounds' ? 'advanced' : d.draft.mode, voiceId: v.id })
    navigate('/studio/music')
    toast.success(`Singing with ${v.name}`, 'Set as the voice in Create.')
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-6 pt-4 pb-8 max-md:px-3">
      <VoiceToolCard className="mb-4" />
      {withVoice.length > 0 && (
        <div className="glass rounded-2xl shadow-[0_18px_40px_-28px_rgb(0_0_0/0.8),inset_0_1px_0_rgb(255_255_255/0.06)] mb-4 flex items-center gap-3 p-3 pl-4 max-md:flex-wrap">
          <Users className="size-4 shrink-0 text-accent" />
          <span className="min-w-0 flex-1 text-[12.5px] text-fg-2">
            {withVoice.length === 1 ? `${withVoice[0].name} has a voice` : `${withVoice.length} of your characters have voices`} — add {withVoice.length === 1 ? 'it' : 'them'} to sing with.
          </span>
          <Menu
            align="end"
            trigger={
              <Button size="sm" icon={<UserRound className="size-3.5" />}>
                Add a character voice
              </Button>
            }
          >
            {withVoice.map((c) => (
              <MenuItem key={c.id} icon={<MicVocal />} onSelect={() => void voiceFromCharacter(c).then((v) => toast.success(`Added ${v.name}`))}>
                {c.name}
              </MenuItem>
            ))}
          </Menu>
        </div>
      )}
      <CardGrid min={170}>
        <NewCard label="Create Voice" hint="Record or upload someone singing" onClick={() => setCreating(true)} className="min-h-[220px]" />
        {sorted.map((v) => (
          <VoiceTile key={v.id} voice={v} onUse={() => use(v)} onRename={() => setRenaming(v)} />
        ))}
      </CardGrid>
      <CreateVoiceDialog open={creating} onClose={() => setCreating(false)} onCreated={(v) => toast.success(`Voice “${v.name}” is ready`)} />
      <NameDialog
        open={!!renaming}
        title="Rename voice"
        initial={renaming?.name ?? ''}
        onClose={() => setRenaming(null)}
        onSave={(name) => renaming && void db.patch('musicVoices', renaming.id, { name, updatedAt: Date.now() })}
      />
    </div>
  )
}

function VoiceTile({ voice, onUse, onRename }: { voice: MusicVoice; onUse: () => void; onRename: () => void }): React.JSX.Element {
  const sample = useDoc('assets', voice.sampleAssetId)
  const key = `voice:${voice.id}`
  const playing = usePreviewKey() === key
  const used = useCollection('songs').filter((s) => s.voiceId === voice.id && !s.trashedAt).length
  const toggle = (): void => {
    if (playing) stopPreview()
    else if (sample) void playPreview(fileUrl(sample.path), key)
  }
  return (
    <motion.div variants={rise} className="group relative flex flex-col gap-2 rounded-2xl p-2 transition-colors hover:bg-white/[0.04]">
      <div className="relative">
        <VoiceArt voice={voice} className="w-full transition-transform duration-500 ease-[var(--ease-out)] group-hover:scale-[1.03]" />
        <button
          aria-label={playing ? 'Stop' : 'Play sample'}
          disabled={!sample}
          onClick={toggle}
          className={cn('absolute right-1 bottom-1 grid size-10 place-items-center rounded-full bg-fg text-bg shadow-[0_8px_24px_-6px_rgb(0_0_0/0.7)] transition-[opacity,transform] duration-200 disabled:hidden', playing ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 max-md:opacity-100')}
        >
          {playing ? <EqBars className="h-3.5" /> : <Play className="ml-0.5 size-4 fill-current" />}
        </button>
        {voice.favorite && <Heart className="absolute top-2 left-2 size-4 fill-current text-accent drop-shadow" />}
      </div>
      <div className="flex min-w-0 items-start gap-1 px-0.5">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold">{voice.name}</div>
          <div className="truncate text-[11.5px] text-fg-3">{voice.description || (voice.characterId ? 'Character voice' : voice.songId ? 'From a song' : 'Your voice')}</div>
          {used > 0 && <div className="text-[11px] text-fg-3">{used} {used === 1 ? 'song' : 'songs'}</div>}
        </div>
        <Menu
          align="end"
          trigger={
            <button aria-label="Voice menu" className="clay-ghost grid size-7 shrink-0 place-items-center rounded-full text-fg-3 hover:text-fg data-[state=open]:text-fg">
              <MoreHorizontal className="size-4" />
            </button>
          }
        >
          <MenuItem icon={<Sparkles />} onSelect={onUse}>
            Use in Create
          </MenuItem>
          <MenuItem icon={<Play />} disabled={!sample} onSelect={toggle}>
            {playing ? 'Stop sample' : 'Play sample'}
          </MenuItem>
          <MenuItem icon={<Heart />} onSelect={() => void db.patch('musicVoices', voice.id, { favorite: !voice.favorite, updatedAt: Date.now() })}>
            {voice.favorite ? 'Unfavorite' : 'Favorite'}
          </MenuItem>
          <MenuItem icon={<Pencil />} onSelect={onRename}>
            Rename
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            icon={<Trash2 />}
            danger
            onSelect={() =>
              openLibraryDialog({
                kind: 'confirm',
                title: `Delete the voice “${voice.name}”?`,
                body: used ? `${used} ${used === 1 ? 'song keeps' : 'songs keep'} its sound — only the voice leaves your library. The recording stays in Assets.` : 'The recording stays in Assets.',
                run: () => void db.remove('musicVoices', voice.id)
              })
            }
          >
            Delete
          </MenuItem>
        </Menu>
      </div>
    </motion.div>
  )
}
