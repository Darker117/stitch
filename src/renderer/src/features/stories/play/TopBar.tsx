// Play-screen top bar: Now Playing (left) and model / undo / redo / settings (right).
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'motion/react'
import { Check, Clapperboard, Feather, Link2, LogOut, Pencil, Redo2, Settings2, Smartphone, Undo2 } from 'lucide-react'
import type { Adventure, Character, StoryCard } from '@shared/types'
import { Button, IconButton } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverClose, Tooltip } from '@/components/ui/overlay'
import { Avatar } from '@/components/ui/misc'
import { fileUrl } from '@/lib/api'
import { cn, pluralize } from '@/lib/utils'
import { ease } from '@/lib/motion'
import { modelLabel, type LlmChoice } from '@/lib/llm'
import { LogoMark } from '@/components/shell/logo'
import { PhoneModelNote } from '@/components/offline'
import { useOffline } from '@/lib/offline'
import { useDoc } from '@/stores/db'
import { useSettings } from '@/stores/settings'
import { CoverArt } from '../components/art'
import { CharacterLinkPicker } from '../components/cards'
import { CastButton } from '../components/cast'
import { useCharacterFace } from '../hooks'
import { ModelChooser } from './ModelChooser'

/** Names an adventure gets before the profile is known. */
const PLACEHOLDER_NAMES = new Set(['', 'You', 'Storyteller', 'Player'])

/**
 * Is the player playing as themselves (not a linked character or a character-creator hero)? Then
 * the profile's name and avatar are who they are — kept live, so edits to the profile show up here.
 */
function useSelf(adv: Adventure): { self: boolean; name?: string; avatar?: string } {
  const settings = useSettings((s) => s.settings)
  const avatar = useDoc('assets', settings?.persona?.avatarAssetId)
  const name = settings?.userName?.trim() || undefined
  const self = !adv.player.characterId && !adv.player.choices?.['character.name'] && (PLACEHOLDER_NAMES.has((adv.player.name ?? '').trim()) || adv.player.name === name)
  return { self, name, avatar: avatar ? fileUrl(avatar.path) : undefined }
}

function PlayerRow({ adv, onChange }: { adv: Adventure; onChange: (p: Partial<Adventure['player']>) => void }): React.JSX.Element {
  const { character, src } = useCharacterFace(adv.player.characterId)
  const me = useSelf(adv)
  const shown = me.self ? (me.name ?? adv.player.name) : adv.player.name
  const [editing, setEditing] = useState(false)
  const [name, setName] = useState(shown)
  return (
    <div className="flex items-center gap-2.5 rounded-xl border border-line bg-white/[0.03] p-2.5">
      <Avatar src={src ?? (me.self ? me.avatar : undefined)} name={shown || character?.name} size={34} className="ring-2 ring-[color-mix(in_oklab,var(--accent)_40%,transparent)]" />
      <div className="min-w-0 flex-1">
        {editing ? (
          <Input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                onChange({ name: name.trim() || adv.player.name })
                setEditing(false)
              }
            }}
            className="h-8"
          />
        ) : (
          <>
            <div className="truncate text-[13px] font-semibold">{shown || 'You'}</div>
            <div className="truncate text-[11px] text-fg-3">{character ? `Playing as ${character.name}` : me.self ? 'Playing as yourself' : 'Player'}</div>
          </>
        )}
      </div>
      {editing ? (
        <IconButton
          label="Save name"
          size="sm"
          onClick={() => {
            onChange({ name: name.trim() || adv.player.name })
            setEditing(false)
          }}
        >
          <Check className="size-3.5" />
        </IconButton>
      ) : (
        <IconButton
          label="Edit name"
          size="sm"
          onClick={() => {
            setName(shown)
            setEditing(true)
          }}
        >
          <Pencil className="size-3.5" />
        </IconButton>
      )}
      <CharacterLinkPicker value={adv.player.characterId} onChange={(id) => onChange({ characterId: id })}>
        <IconButton label="Play as a Stitch character" size="sm">
          <Link2 className="size-3.5" />
        </IconButton>
      </CharacterLinkPicker>
    </div>
  )
}

export function TopBar({
  adv,
  model,
  panelOpen,
  onTogglePanel,
  onModel,
  onPlayer,
  onUndo,
  onRedo,
  onStudio,
  busy,
  onCards,
  onAddCast
}: {
  adv: Adventure
  model?: LlmChoice
  panelOpen: boolean
  onTogglePanel: () => void
  onModel: (c: LlmChoice) => void
  onPlayer: (p: Partial<Adventure['player']>) => void
  onUndo: () => void
  onRedo: () => void
  onStudio: () => void
  busy: boolean
  /** Edit the story's cards (the cast lives there). */
  onCards: (fn: (cur: StoryCard[]) => StoryCard[]) => void
  onAddCast: (characters: Character[], announce: boolean) => void
}): React.JSX.Element {
  const navigate = useNavigate()
  const [modelsOpen, setModelsOpen] = useState(false)
  // The phone app offline: turns are written by the phone's own model.
  const offline = useOffline((s) => s.offline)
  const phoneModel = useOffline((s) => s.phoneModel)
  // Playing as yourself: the story's player name follows the profile (it may have been a placeholder
  // when the adventure started, or the profile changed since).
  const me = useSelf(adv)
  useEffect(() => {
    if (me.self && me.name && adv.player.name !== me.name) onPlayer({ name: me.name })
  }, [me.self, me.name]) // eslint-disable-line react-hooks/exhaustive-deps
  const turns = adv.actions.filter((a) => a.type !== 'start').length
  const canUndo = !busy && adv.actions.length > 1
  const canRedo = !busy && adv.redo.length > 0

  return (
    <>
      <motion.div initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.5, ease, delay: 0.1 }} className="no-drag absolute top-[7px] left-3 z-[60] max-md:top-[calc(var(--sat,0px)+8px)] max-md:max-w-[calc(100%-228px)]">
        <Popover
          side="bottom"
          align="start"
          className="w-[320px] p-3"
          trigger={
            <button className="group flex h-9 max-w-[360px] items-center gap-2.5 rounded-xl border border-line bg-[var(--panel)] pr-3.5 pl-1 backdrop-blur-xl transition hover:border-line-strong max-md:h-10 max-md:max-w-full max-md:gap-2 max-md:rounded-[14px] max-md:pr-3 max-md:active:scale-[0.97]">
              <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-[color-mix(in_oklab,var(--fg)_7%,transparent)] transition-transform duration-300 group-hover:scale-105 max-md:size-8 max-md:rounded-[10px]">
                <LogoMark size={19} />
              </span>
              <span className="truncate font-serif text-[14px] font-semibold" style={{ color: 'var(--st-text)' }}>
                {adv.title || 'Untitled adventure'}
              </span>
            </button>
          }
        >
          <div className="label-caps px-1 pb-2">Now playing</div>
          <div className="overflow-hidden rounded-xl border border-line">
            <CoverArt coverAssetId={adv.coverAssetId} template={undefined} compact className="aspect-[16/7] w-full">
              <div className="absolute inset-0 bg-[linear-gradient(to_top,rgb(0_0_0/0.7),transparent_60%)]" />
              <div className="absolute inset-x-0 bottom-0 p-3">
                <div className="truncate font-serif text-[16px] font-semibold text-white">{adv.title || 'Untitled adventure'}</div>
                <div className="text-[11px] text-white/70">{pluralize(turns, 'turn')}</div>
              </div>
            </CoverArt>
          </div>
          <div className="mt-3">
            <PlayerRow adv={adv} onChange={onPlayer} />
          </div>
          <PopoverClose asChild>
            <Button variant="secondary" className="mt-3 w-full" icon={<Clapperboard className="size-3.5" />} disabled={!adv.actions.some((a) => a.media?.length)} onClick={onStudio}>
              Send to Studio
            </Button>
          </PopoverClose>
          <PopoverClose asChild>
            <Button variant="danger" className="mt-2 w-full tracking-wide uppercase" icon={<LogOut className="size-3.5" />} onClick={() => navigate('/stories')}>
              Exit game
            </Button>
          </PopoverClose>
        </Popover>
      </motion.div>

      <motion.div initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.5, ease, delay: 0.15 }} className="no-drag absolute top-[7px] right-[150px] z-[60] flex items-center gap-1 rounded-xl border border-line bg-[var(--panel)] p-0.5 backdrop-blur-xl max-md:top-[calc(var(--sat,0px)+8px)] max-md:right-3 max-md:gap-0.5 max-md:rounded-[14px]">
        <Popover open={modelsOpen} onOpenChange={setModelsOpen} side="bottom" align="end" className="w-[400px] p-3" trigger={
          <button
            aria-label={offline ? `Story model: on this phone${phoneModel ? ` (${phoneModel})` : ''}` : `Story model: ${modelLabel(model)}`}
            className={cn('relative flex h-8 items-center gap-1.5 rounded-[10px] px-2.5 text-[12px] font-medium text-fg-2 transition hover:bg-white/[0.07] hover:text-fg max-md:size-9 max-md:justify-center max-md:px-0', offline && 'text-accent')}
          >
            {offline ? <Smartphone className="size-3.5 max-md:size-4" /> : <Feather className="size-3.5 max-md:size-4" />}
            <span className="max-w-[140px] truncate max-md:hidden">{offline ? 'On this phone' : modelLabel(model)}</span>
            {offline && <span className={cn('absolute top-1 right-1 size-1.5 rounded-full md:hidden', phoneModel ? 'bg-accent shadow-[0_0_6px_var(--accent)]' : 'bg-warning')} />}
          </button>
        }>
          <div className="label-caps px-1 pb-3">Story models</div>
          <PhoneModelNote className="mb-3" />
          <div className="max-h-[62vh] overflow-y-auto px-0.5 pb-0.5 max-md:max-h-[58vh]">
            <ModelChooser current={model} onUse={onModel} onDone={() => setModelsOpen(false)} />
          </div>
        </Popover>
        <CastButton cards={adv.cards} onChange={onCards} onAdd={onAddCast} busy={busy} />
        <Tooltip content="Undo">
          <IconButton label="Undo" size="md" onClick={onUndo} disabled={!canUndo} className="size-8 max-md:size-9">
            <Undo2 className="size-4" />
          </IconButton>
        </Tooltip>
        <Tooltip content="Redo">
          <IconButton label="Redo" size="md" onClick={onRedo} disabled={!canRedo} className="size-8 max-md:size-9">
            <Redo2 className="size-4" />
          </IconButton>
        </Tooltip>
        <Tooltip content={panelOpen ? 'Close settings' : 'Settings'}>
          <IconButton label="Settings" size="md" onClick={onTogglePanel} className={cn('size-8 max-md:size-9', panelOpen && 'bg-[color-mix(in_oklab,var(--accent)_16%,transparent)] text-accent')}>
            <Settings2 className="size-4" />
          </IconButton>
        </Tooltip>
      </motion.div>
    </>
  )
}
