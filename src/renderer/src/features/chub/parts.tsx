// Small Chub pieces shared by the browser, details, recommendations and the account panel.
import { useEffect, useId, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { BookOpenText, ExternalLink, EyeOff, Flame, Globe, LogOut, MessagesSquare, RefreshCw, ShieldAlert, ShieldCheck, SlidersHorizontal, Theater, UserRound, WifiOff } from 'lucide-react'
import type { ChubItem, ChubKind, ChubLink, ChubStatus } from '@shared/chub'
import { Button } from '@/components/ui/button'
import { Avatar } from '@/components/ui/misc'
import { Menu, MenuItem, MenuSeparator } from '@/components/ui/overlay'
import { invoke } from '@/lib/api'
import { cn } from '@/lib/utils'
import { ease, spring } from '@/lib/motion'
import { useOffline } from '@/lib/offline'
import { chubUrl, isReachable, useChub, useChubPrefs } from './api'

/** Load the status once for any Chub surface. */
export function useChubStatus(): ChubStatus | null {
  const status = useChub((s) => s.status)
  const load = useChub((s) => s.load)
  useEffect(() => {
    void load()
  }, [load])
  return status
}

/** The Chub badge (a globe in the theme's soft gradient — not Chub's own logo). */
export function ChubMark({ size = 28, className }: { size?: number; className?: string }): React.JSX.Element {
  return (
    <span className={cn('grid shrink-0 place-items-center rounded-[30%] bg-grad-soft text-accent ring-1 ring-line', className)} style={{ width: size, height: size }}>
      <Globe style={{ width: size * 0.52, height: size * 0.52 }} />
    </span>
  )
}

/** Show / Block NSFW, bound to `chub:setNsfw`. */
export function NsfwToggle({ className, compact }: { className?: string; compact?: boolean }): React.JSX.Element {
  const status = useChub((s) => s.status)
  const setNsfw = useChub((s) => s.setNsfw)
  const id = useId()
  const on = !!status?.nsfw
  const items = [
    { v: false, label: compact ? 'Block' : 'Block NSFW', icon: <ShieldCheck /> },
    { v: true, label: compact ? 'Show' : 'Show NSFW', icon: <Flame /> }
  ]
  return (
    <div
      role="radiogroup"
      aria-label="NSFW content"
      className={cn('inline-flex h-8 shrink-0 items-center gap-0.5 rounded-full border border-line bg-white/[0.03] p-0.5 max-md:h-9', !status && 'opacity-50', className)}
    >
      {compact && <span className="label-caps pr-1 pl-2 text-[10px]">NSFW</span>}
      {items.map((it) => {
        const active = on === it.v
        return (
          <button
            key={String(it.v)}
            role="radio"
            aria-checked={active}
            disabled={!status}
            onClick={() => !active && void setNsfw(it.v)}
            className={cn('relative flex h-full items-center gap-1.5 rounded-full px-2.5 text-[11.5px] font-semibold transition-colors duration-200 [&>svg]:relative [&>svg]:size-3.5', active ? (it.v ? 'text-[oklch(0.85_0.12_30)]' : 'text-fg') : 'text-fg-3 hover:text-fg-2')}
          >
            {active && (
              <motion.span
                layoutId={`nsfw-${id}`}
                transition={spring}
                className={cn('absolute inset-0 rounded-full border', it.v ? 'border-[oklch(0.7_0.17_28/0.45)] bg-[oklch(0.6_0.18_28/0.18)]' : 'border-line-strong bg-white/[0.1]')}
              />
            )}
            {it.icon}
            <span className="relative">{it.label}</span>
          </button>
        )
      })}
    </div>
  )
}

/** Chub blocked / offline: a clear note; card files keep working. (The phone without its PC shows `NeedsPc` instead.) */
export function ReachNote({ status, onImportFile, className }: { status: ChubStatus | null; onImportFile?: () => void; className?: string }): React.JSX.Element | null {
  const load = useChub((s) => s.load)
  const checking = useChub((s) => s.checking)
  const offline = useOffline((s) => s.offline)
  const show = !offline && !!status && !isReachable(status)
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.div
          initial={{ opacity: 0, y: -6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.3, ease }}
          className={cn('flex items-start gap-3 rounded-2xl border border-[color-mix(in_oklab,var(--warning)_30%,transparent)] bg-[color-mix(in_oklab,var(--warning)_7%,transparent)] p-3.5 max-md:flex-col max-md:gap-2.5', className)}
        >
          <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-[color-mix(in_oklab,var(--warning)_14%,transparent)] text-warning max-md:hidden">
            {status?.reachable === 'blocked' ? <ShieldAlert className="size-4" /> : <WifiOff className="size-4" />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-semibold">
              {status?.reachable === 'blocked' ? 'Chub is blocked where you are' : 'Chub can’t be reached right now'}
            </div>
            <div className="mt-0.5 text-[12px] leading-snug text-fg-2">
              {status?.message ||
                (status?.reachable === 'blocked' ? 'Chub refuses connections from your region, so browsing and uploading are off.' : 'Stitch got no answer from chub.ai — check your connection.')}{' '}
              Card files (PNG, JSON, CharX), lorebooks and presets still import and export.
            </div>
          </div>
          <div className="flex shrink-0 gap-2">
            {onImportFile && (
              <Button size="sm" variant="secondary" onClick={onImportFile} className="max-md:h-9">
                Import card file
              </Button>
            )}
            <Button size="sm" variant="ghost" loading={checking} icon={<RefreshCw className="size-3.5" />} onClick={() => void load(true)} className="max-md:h-9">
              Try again
            </Button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/** Signed-in chip with a menu, or a Sign in button. */
export function AccountChip({ onSignIn, className }: { onSignIn: () => void; className?: string }): React.JSX.Element | null {
  const status = useChub((s) => s.status)
  const signOut = useChub((s) => s.signOut)
  if (!status) return null
  if (!status.signedIn) {
    return (
      <Button size="sm" variant="secondary" icon={<UserRound className="size-3.5" />} onClick={onSignIn} className={cn('max-md:h-9', className)}>
        Sign in
      </Button>
    )
  }
  const name = status.user?.name ?? 'Chub account'
  return (
    <Menu
      align="end"
      trigger={
        <button className={cn('flex h-8 max-w-[180px] items-center gap-2 rounded-full border border-line bg-white/[0.04] py-0.5 pr-3 pl-0.5 text-[12px] font-medium transition hover:border-line-strong hover:bg-white/[0.07] max-md:h-9', className)}>
          <Avatar src={status.user?.avatarUrl} name={name} size={26} />
          <span className="truncate">{name}</span>
        </button>
      }
    >
      <MenuItem icon={<ExternalLink />} onSelect={() => void invoke('sys:openExternal', `https://chub.ai/users/${encodeURIComponent(name)}`)}>
        My page on chub.ai
      </MenuItem>
      <MenuSeparator />
      <MenuItem icon={<LogOut />} onSelect={() => void signOut()}>
        Sign out
      </MenuItem>
    </Menu>
  )
}

/**
 * A Chub picture. NSFW items are blurred while NSFW is blocked (they normally never show then), and while shown
 * only if the viewer chose "Blur NSFW pictures" — hovering (or `reveal`) un-blurs.
 */
export function ChubImage({ item, className, imgClassName, reveal, rounded = 'rounded-2xl' }: { item: Pick<ChubItem, 'avatarUrl' | 'name' | 'nsfw' | 'kind'>; className?: string; imgClassName?: string; reveal?: boolean; rounded?: string }): React.JSX.Element {
  const nsfwOn = useChub((s) => !!s.status?.nsfw)
  const blurPref = useChubPrefs((s) => s.blurNsfw)
  const [failed, setFailed] = useState(false)
  const [hover, setHover] = useState(false)
  const blurred = item.nsfw && (!nsfwOn || blurPref) && !(reveal || (nsfwOn && hover))
  const src = !failed ? item.avatarUrl : undefined
  return (
    <div className={cn('relative overflow-hidden bg-white/[0.03]', rounded, className)} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      {src ? (
        <img
          src={src}
          alt=""
          loading="lazy"
          draggable={false}
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className={cn('absolute inset-0 size-full object-cover transition-[filter,transform] duration-500 ease-out', blurred && 'scale-110 blur-xl', imgClassName)}
        />
      ) : (
        <div className="absolute inset-0 grid place-items-center bg-grad-soft">
          <Avatar name={item.name} size={48} />
        </div>
      )}
      {blurred && (
        <div className="absolute inset-0 grid place-items-center">
          <span className="flex items-center gap-1 rounded-full bg-black/45 px-2 py-1 text-[10.5px] font-semibold text-white/85 backdrop-blur-md">
            <EyeOff className="size-3" /> NSFW
          </span>
        </div>
      )}
    </div>
  )
}

export function NsfwBadge({ className }: { className?: string }): React.JSX.Element {
  return (
    <span className={cn('inline-flex h-5 items-center gap-1 rounded-md px-1.5 text-[10px] font-bold tracking-wide text-[oklch(0.85_0.12_28)] ring-1 ring-[oklch(0.7_0.17_28/0.45)] backdrop-blur-md', 'bg-[oklch(0.35_0.12_28/0.55)]', className)}>
      NSFW
    </span>
  )
}

export function KindIcon({ kind, className }: { kind: ChubKind; className?: string }): React.JSX.Element {
  const c = cn('size-3.5', className)
  if (kind === 'lorebook') return <BookOpenText className={c} />
  if (kind === 'preset') return <SlidersHorizontal className={c} />
  if (kind === 'stage') return <Theater className={c} />
  if (kind === 'chat') return <MessagesSquare className={c} />
  return <UserRound className={c} />
}

/** Where a Stitch doc came from on Chub (or which card file): "From Chub · author/slug", opens it on chub.ai. */
export function ChubOrigin({ link, className }: { link?: ChubLink; className?: string }): React.JSX.Element | null {
  if (!link || (!link.fullPath && !link.file && !link.uploaded)) return null
  const path = link.fullPath
  const url = path ? chubUrl({ kind: link.kind ?? 'character', fullPath: path }) : link.uploaded ? chubUrl({ kind: link.kind ?? 'character', fullPath: link.uploaded.fullPath }) : null
  const file = link.file?.split(/[\/]/).pop()
  return (
    <button
      disabled={!url}
      onClick={() => url && void invoke('sys:openExternal', url)}
      className={cn('flex w-full items-center gap-2.5 rounded-xl border border-line bg-white/[0.03] px-3 py-2.5 text-left transition-colors hover:border-line-strong hover:bg-white/[0.05] disabled:pointer-events-none', className)}
    >
      <Globe className="size-3.5 shrink-0 text-accent" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] font-medium">{path ? `From Chub · ${path}` : file ? `From a card file · ${file}` : 'On Chub'}</span>
        <span className="block truncate text-[11px] text-fg-3">
          {link.uploaded ? `You uploaded it as ${link.uploaded.fullPath}` : path ? 'Opens its page on chub.ai' : 'Imported from a Tavern card'}
        </span>
      </span>
      {url && <ExternalLink className="size-3.5 shrink-0 text-fg-3" />}
    </button>
  )
}
