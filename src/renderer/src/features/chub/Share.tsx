// Stitch → out: export a character, a scenario / adventure or a story's cards as a card file (PNG / JSON /
// CharX) or a lorebook, and upload them to the signed-in Chub account (or update the item they came from).
// Entry points: the character menu, scenario menus, a story's Details and the story cards' Chub menu.
import { useEffect, useId, useMemo, useState } from 'react'
import { motion } from 'motion/react'
import { BookOpenText, CloudUpload, FileArchive, FileDown, FileImage, FileJson, FileUp, Globe, Layers, Plus } from 'lucide-react'
import type { ChubItem, ChubLink, ChubSource } from '@shared/chub'
import type { ID, StoryCard } from '@shared/types'
import { Button, IconButton } from '@/components/ui/button'
import { SwitchRow } from '@/components/ui/controls'
import { Input, Textarea } from '@/components/ui/input'
import { Field } from '@/components/ui/misc'
import { Dialog, Menu, MenuItem, MenuLabel, MenuSeparator } from '@/components/ui/overlay'
import { errorText, invoke } from '@/lib/api'
import { cn, pluralize } from '@/lib/utils'
import { spring } from '@/lib/motion'
import { useOffline } from '@/lib/offline'
import { isPhone } from '@/lib/platform'
import { useDoc } from '@/stores/db'
import { toast, useToasts } from '@/stores/toast'
import { chubCall, chubUrl, isReachable, useChub } from './api'
import { SignInDialog } from './Account'
import { ChubBrowser } from './Browser'
import type { StoryTarget } from './actions'
import { useCardFile } from './Files'
import { ChubOrigin, useChubStatus } from './parts'
import { isNsfwTag, TagChip } from './tags'

export type ExportFormat = 'png' | 'json' | 'charx' | 'lorebook'
export type ShareMode = 'export' | 'upload' | null

function safeName(s: string): string {
  return (s || 'untitled').replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '').trim().slice(0, 80) || 'untitled'
}

/**
 * The Chub item an upload may update: the one the user uploaded from Stitch before, or the one it was imported from
 * when it's the signed-in user's own (someone else's item can't be updated — that upload makes their own copy).
 */
function updatablePath(link: ChubLink | undefined, user: string | undefined): string | undefined {
  if (link?.uploaded?.fullPath) return link.uploaded.fullPath
  const p = link?.fullPath
  if (p && user && p.split('/')[0]?.toLowerCase() === user.toLowerCase()) return p
  return undefined
}

/** What a source is called and what it carries. */
function useSourceInfo(source: ChubSource | null): { name: string; tagline: string; tags: string[]; nsfw: boolean; link?: ChubLink; kind: 'character' | 'story' | 'cards'; cards: number } {
  const character = useDoc('characters', source?.characterId)
  const scenario = useDoc('scenarios', source?.scenarioId ?? (source?.cards?.from === 'scenario' ? source.cards.id : undefined))
  const adventure = useDoc('adventures', source?.adventureId ?? (source?.cards?.from === 'adventure' ? source.cards.id : undefined))
  return useMemo(() => {
    if (source?.cards) {
      const doc = scenario ?? adventure
      const all = doc?.cards ?? []
      const n = source.cards.cardIds?.length ?? all.length
      return { name: `${doc?.title || 'Story'} lorebook`, tagline: '', tags: doc?.tags ?? [], nsfw: false, kind: 'cards', cards: n }
    }
    if (character) return { name: character.name, tagline: '', tags: character.tags, nsfw: !!character.chub?.card?.data.tags?.some(isNsfwTag), link: character.chub, kind: 'character', cards: 0 }
    const doc = scenario ?? adventure
    return { name: doc?.title || 'Untitled story', tagline: doc?.description?.split('\n')[0]?.slice(0, 120) ?? '', tags: doc?.tags ?? [], nsfw: doc?.contentRating === 'mature', link: doc?.chub, kind: 'story', cards: doc?.cards.length ?? 0 }
  }, [source, character, scenario, adventure])
}

// ─── Export ──────────────────────────────────────────────────────────────────

const FORMATS: { value: ExportFormat; title: string; body: string; icon: React.ReactNode; ext: string }[] = [
  { value: 'png', title: 'PNG card', body: 'The picture with the card inside — what Chub, SillyTavern and most apps import.', icon: <FileImage />, ext: 'png' },
  { value: 'json', title: 'JSON card', body: 'Character Card V2 / V3 as text.', icon: <FileJson />, ext: 'json' },
  { value: 'charx', title: 'CharX', body: 'V3 package with the card and its pictures.', icon: <FileArchive />, ext: 'charx' },
  { value: 'lorebook', title: 'Lorebook', body: 'Story cards as a character book / lorebook JSON.', icon: <BookOpenText />, ext: 'json' }
]

export function ChubExportDialog({ open, onClose, source }: { open: boolean; onClose: () => void; source: ChubSource | null }): React.JSX.Element {
  const info = useSourceInfo(source)
  const formats = info.kind === 'cards' ? FORMATS.filter((f) => f.value === 'lorebook') : info.kind === 'character' ? FORMATS.filter((f) => f.value !== 'lorebook') : FORMATS
  const [format, setFormat] = useState<ExportFormat>('png')
  const [busy, setBusy] = useState(false)
  const layoutId = useId()
  useEffect(() => {
    if (open) setFormat(info.kind === 'cards' ? 'lorebook' : 'png')
  }, [open, info.kind])
  const go = async (): Promise<void> => {
    if (!source) return
    const f = FORMATS.find((x) => x.value === format)!
    const dest = await invoke('sys:saveDialog', { defaultPath: `${safeName(info.name)}.${f.ext}`, filters: [{ name: f.title, extensions: [f.ext] }] })
    if (!dest) return
    setBusy(true)
    try {
      await chubCall('chub:exportFile', source, dest, format)
      useToasts.getState().push({ title: 'Exported', body: dest, tone: 'success', ms: 6000, action: { label: 'Show', run: () => void invoke('sys:showInFolder', dest) } })
      onClose()
    } catch (err) {
      toast.error('Export failed', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && !busy && onClose()}
      title={`Export ${info.name}`}
      description={isPhone ? 'Card files are saved on your PC — export from Stitch there (or upload to Chub from here).' : info.kind === 'cards' ? `${pluralize(info.cards, 'story card')} as a lorebook any Tavern app reads.` : 'As a Tavern character card — opens in Chub, SillyTavern and Stitch.'}
      width={520}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy} className="max-md:hidden">
            Cancel
          </Button>
          <Button variant="primary" icon={<FileDown className="size-3.5" />} loading={busy} disabled={isPhone} onClick={() => void go()} className="max-md:flex-1">
            Export…
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-2 p-4 max-md:grid-cols-1 max-md:p-3">
        {formats.map((f) => {
          const active = format === f.value
          return (
            <motion.button
              key={f.value}
              whileTap={{ scale: 0.98 }}
              onClick={() => setFormat(f.value)}
              aria-pressed={active}
              className={cn('relative flex items-start gap-3 rounded-xl border p-3 text-left transition-colors duration-200', active ? 'border-transparent' : 'border-line bg-white/[0.03] hover:bg-white/[0.06]', formats.length === 1 && 'col-span-2 max-md:col-span-1')}
            >
              {active && <motion.span layoutId={layoutId} transition={spring} className="absolute inset-0 rounded-xl border border-[color-mix(in_oklab,var(--accent)_45%,transparent)] bg-[color-mix(in_oklab,var(--accent)_9%,transparent)]" />}
              <span className={cn('relative grid size-9 shrink-0 place-items-center rounded-lg [&>svg]:size-4', active ? 'bg-grad text-white' : 'bg-white/[0.06] text-fg-2')}>{f.icon}</span>
              <span className="relative min-w-0">
                <span className="block text-[13px] font-semibold">{f.title}</span>
                <span className="block text-[11.5px] leading-snug text-fg-3">{f.body}</span>
              </span>
            </motion.button>
          )
        })}
      </div>
    </Dialog>
  )
}

// ─── Upload ──────────────────────────────────────────────────────────────────

function TagsInput({ tags, onChange }: { tags: string[]; onChange: (t: string[]) => void }): React.JSX.Element {
  const [v, setV] = useState('')
  const add = (): void => {
    const parts = v
      .split(',')
      .map((t) => t.trim().replace(/^#/, ''))
      .filter(Boolean)
    const next = [...tags]
    for (const t of parts) if (!next.some((x) => x.toLowerCase() === t.toLowerCase())) next.push(t)
    onChange(next.slice(0, 30))
    setV('')
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2">
        <Input value={v} onChange={(e) => setV(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), add())} placeholder="Add tags (comma separated)" />
        <IconButton label="Add tag" variant="secondary" onClick={add} disabled={!v.trim()} className="max-md:size-9">
          <Plus className="size-4" />
        </IconButton>
      </div>
      {tags.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {tags.map((t) => (
            <TagChip key={t} tag={t} onRemove={(x) => onChange(tags.filter((y) => y !== x))} />
          ))}
        </div>
      )}
    </div>
  )
}

export function ChubUploadDialog({ open, onClose, source }: { open: boolean; onClose: () => void; source: ChubSource | null }): React.JSX.Element {
  const status = useChubStatus()
  const offline = useOffline((s) => s.offline)
  const info = useSourceInfo(source)
  const [name, setName] = useState('')
  const [tagline, setTagline] = useState('')
  const [tags, setTags] = useState<string[]>([])
  const [nsfw, setNsfw] = useState(false)
  const [pub, setPub] = useState(false)
  const [update, setUpdate] = useState(true)
  const [busy, setBusy] = useState(false)
  const [signIn, setSignIn] = useState(false)
  useEffect(() => {
    if (!open) return
    setName(info.name)
    setTagline(info.tagline)
    setTags(info.tags)
    setNsfw(info.nsfw || info.tags.some(isNsfwTag))
    setPub(false)
    setUpdate(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  const reachable = !offline && !!status && isReachable(status)
  const signedIn = !!status?.signedIn
  const fullPath = updatablePath(info.link, status?.user?.name)
  const go = async (): Promise<void> => {
    if (!source) return
    setBusy(true)
    try {
      const item: ChubItem = await chubCall('chub:upload', source, { name: name.trim() || undefined, tagline: tagline.trim() || undefined, tags, nsfw, public: pub, fullPath: update ? fullPath : undefined })
      useToasts.getState().push({
        title: update && fullPath ? `Updated ${item.name} on Chub` : `Uploaded ${item.name} to Chub`,
        body: pub ? 'It’s public.' : 'Only you can see it until you make it public.',
        tone: 'success',
        ms: 7000,
        action: { label: 'Open', run: () => void invoke('sys:openExternal', chubUrl(item)) }
      })
      onClose()
    } catch (err) {
      toast.error('Upload failed', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && !busy && onClose()}
      title={info.kind === 'cards' ? 'Upload as a lorebook' : 'Upload to Chub'}
      description={info.kind === 'character' ? 'Your character as a Chub card — portrait, description, voice notes stay in Stitch.' : info.kind === 'story' ? 'The scenario as a Chub card: opening as the greeting, plot and instructions as prompts, story cards as its lorebook.' : `${pluralize(info.cards, 'story card')} as a Chub lorebook.`}
      width={540}
      footer={
        reachable && signedIn ? (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy} className="max-md:hidden">
              Cancel
            </Button>
            <Button variant="primary" icon={<CloudUpload className="size-3.5" />} loading={busy} disabled={!name.trim()} onClick={() => void go()} className="max-md:flex-1">
              {update && fullPath ? 'Update on Chub' : 'Upload'}
            </Button>
          </>
        ) : undefined
      }
    >
      {!reachable ? (
        <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
          <Globe className="size-6 text-fg-3" />
          <div className="text-[14px] font-semibold">{offline ? 'Chub needs your PC' : 'Chub can’t be reached'}</div>
          <p className="max-w-sm text-[12.5px] text-fg-2">{offline ? 'Reconnect to upload.' : status?.message || 'Uploading waits until chub.ai answers. You can still export a card file and upload it on chub.ai yourself.'}</p>
        </div>
      ) : !signedIn ? (
        <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
          <CloudUpload className="size-6 text-fg-3" />
          <div className="text-[14px] font-semibold">Sign in to upload</div>
          <p className="max-w-sm text-[12.5px] text-fg-2">Uploads go to your own Chub account.</p>
          <Button variant="primary" onClick={() => setSignIn(true)}>
            Sign in to Chub
          </Button>
          <SignInDialog open={signIn} onClose={() => setSignIn(false)} />
        </div>
      ) : (
        <div className="flex flex-col gap-4 p-5 max-md:p-4">
          {fullPath ? (
            <div className="rounded-xl border border-line bg-white/[0.025] p-3">
              <SwitchRow label="Update your Chub item" help={<span className="font-mono text-[11.5px]">{fullPath}</span>} checked={update} onChange={setUpdate} />
            </div>
          ) : info.link?.fullPath ? (
            <p className="rounded-xl border border-line bg-white/[0.025] px-3 py-2.5 text-[12px] leading-snug text-fg-2">
              It came from <span className="font-mono">{info.link.fullPath}</span> on Chub — uploading makes a copy on your own account. Credit the creator in the tagline or notes.
            </p>
          ) : null}
          <Field label="Name">
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Tagline" help="One line shown under the name on Chub.">
            <Textarea value={tagline} onChange={(e) => setTagline(e.target.value)} minRows={1} maxRows={3} />
          </Field>
          <Field label="Tags">
            <TagsInput tags={tags} onChange={setTags} />
          </Field>
          <div className="flex flex-col gap-3 rounded-xl border border-line bg-white/[0.025] p-3">
            <SwitchRow label="NSFW" help="Mark it for mature audiences (Chub hides it from people who block NSFW)." checked={nsfw} onChange={setNsfw} />
            <SwitchRow label="Public" help={pub ? 'Anyone on Chub can find and download it.' : 'Private: only you see it until you publish it.'} checked={pub} onChange={setPub} />
          </div>
        </div>
      )}
    </Dialog>
  )
}

/** Export / upload dialogs for one source; `mode` picks which is open. */
export function ChubShareDialogs({ mode, source, onClose }: { mode: ShareMode; source: ChubSource | null; onClose: () => void }): React.JSX.Element {
  return (
    <>
      <ChubExportDialog open={mode === 'export'} onClose={onClose} source={source} />
      <ChubUploadDialog open={mode === 'upload'} onClose={onClose} source={source} />
    </>
  )
}

/** A story's Details → "Chub.ai": export the scenario / adventure as a card, upload it. */
export function ChubShareSection({ source, className }: { source: ChubSource; className?: string }): React.JSX.Element {
  const [mode, setMode] = useState<ShareMode>(null)
  const offline = useOffline((s) => s.offline)
  const scenario = useDoc('scenarios', source.scenarioId)
  const adventure = useDoc('adventures', source.adventureId)
  const link = (scenario ?? adventure)?.chub
  return (
    <div className={cn('flex flex-col gap-2.5', className)}>
      <div className="label-caps">Chub.ai &amp; Tavern cards</div>
      <ChubOrigin link={link} />
      <div className="flex flex-wrap gap-2">
        <Button icon={<FileDown className="size-3.5" />} onClick={() => setMode('export')}>
          Export card
        </Button>
        <Button icon={<CloudUpload className="size-3.5" />} disabled={offline} onClick={() => setMode('upload')}>
          Upload to Chub
        </Button>
      </div>
      <ChubShareDialogs mode={mode} source={source} onClose={() => setMode(null)} />
    </div>
  )
}

// ─── Story cards: the Chub menu ──────────────────────────────────────────────

/** Browse Chub lorebooks (and characters' books) to add to one story. */
export function ChubLorePicker({ open, onClose, target }: { open: boolean; onClose: () => void; target: StoryTarget & { beforeWrite?: () => Promise<void> } }): React.JSX.Element {
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()} title={`Add lorebooks to “${target.title || 'this story'}”`} description="Entries become story cards that come into the context when their keywords appear." width={980}>
      <div className="p-4 max-md:p-3">
        <ChubBrowser id="lore-picker" kind="lorebook" kinds={['lorebook', 'character']} ctx={{ target, onAdded: onClose }} grid="grid-cols-[repeat(auto-fill,minmax(176px,1fr))] max-md:grid-cols-2" />
      </div>
    </Dialog>
  )
}

/**
 * The story cards toolbar's Chub menu: add a lorebook from Chub or a file, export the cards as a lorebook, upload
 * them. `beforeWrite` flushes the open editor before main adds cards.
 */
export function ChubCardsMenu({ story, cards, beforeWrite }: { story: StoryTarget; cards: StoryCard[]; beforeWrite?: () => Promise<void> }): React.JSX.Element {
  const [picker, setPicker] = useState(false)
  const [mode, setMode] = useState<ShareMode>(null)
  const status = useChub((s) => s.status)
  const offline = useOffline((s) => s.offline)
  const target = useMemo(() => ({ ...story, beforeWrite }), [story, beforeWrite])
  const file = useCardFile({ target })
  const source: ChubSource = { cards: { from: story.kind, id: story.id as ID } }
  return (
    <>
      <Menu
        align="end"
        trigger={
          <Button size="sm" variant="secondary" icon={<Globe className="size-3.5" />} className="tracking-wide uppercase max-md:h-9">
            Chub
          </Button>
        }
      >
        <MenuLabel>Add to these cards</MenuLabel>
        <MenuItem icon={<Layers />} disabled={offline || (!!status && !isReachable(status))} hint={offline ? 'Needs PC' : status && !isReachable(status) ? 'Unreachable' : undefined} onSelect={() => setPicker(true)} description="Browse lorebooks on chub.ai">
          Lorebook from Chub…
        </MenuItem>
        <MenuItem icon={<FileUp />} onSelect={() => void file.pick()} description="A lorebook JSON, or a card with a character book">
          Lorebook or card file…
        </MenuItem>
        <MenuSeparator />
        <MenuLabel>Share these cards</MenuLabel>
        <MenuItem icon={<FileDown />} disabled={!cards.length} onSelect={() => setMode('export')}>
          Export as lorebook…
        </MenuItem>
        <MenuItem icon={<CloudUpload />} disabled={!cards.length || offline} onSelect={() => setMode('upload')}>
          Upload as lorebook…
        </MenuItem>
      </Menu>
      <ChubLorePicker open={picker} onClose={() => setPicker(false)} target={target} />
      <ChubShareDialogs mode={mode} source={source} onClose={() => setMode(null)} />
      {file.element}
    </>
  )
}

/** Menu items for a character / scenario menu ("Export card…", "Upload to Chub…"); the dialogs render via `ChubShareDialogs`. */
export function ChubShareMenuItems({ onMode }: { onMode: (m: ShareMode) => void }): React.JSX.Element {
  const offline = useOffline((s) => s.offline)
  return (
    <>
      <MenuItem icon={<FileDown />} onSelect={() => onMode('export')}>
        Export card…
      </MenuItem>
      <MenuItem icon={<CloudUpload />} disabled={offline} onSelect={() => onMode('upload')}>
        Upload to Chub…
      </MenuItem>
    </>
  )
}
