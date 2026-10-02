// The top bar's Chats button: a glass drawer from the left with every chat (the desktop dock's Chats flyout),
// New chat and search, and a footer with the profile (Settings) and the PC's ComfyUI at a glance. Pages live in
// the tab bar and its pop-out (`TabBar`, `MoreDock`), so this is just the conversations.
import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'motion/react'
import { Cpu, Plus, Search } from 'lucide-react'
import { ChatList, useComfyStatus } from '@/components/shell/sidebar'
import { Button, IconButton } from '@/components/ui/button'
import { Avatar } from '@/components/ui/misc'
import { fileUrl } from '@/lib/api'
import { ease } from '@/lib/motion'
import { useDoc } from '@/stores/db'
import { useAppSettings } from '@/stores/settings'
import { pushBack } from './back'
import { tap } from './haptics'
import { useAssetNsfw } from '@/components/nsfw'

export function ChatsDrawer({ open, onClose, onSearch }: { open: boolean; onClose: () => void; onSearch: () => void }): React.JSX.Element {
  const navigate = useNavigate()
  const settings = useAppSettings()
  const avatar = useDoc('assets', settings?.persona?.avatarAssetId)
  const avatarNsfw = useAssetNsfw(avatar)
  const comfy = useComfyStatus()
  useEffect(() => (open ? pushBack(onClose) : undefined), [open, onClose])
  const go = (to: string): void => {
    tap()
    onClose()
    navigate(to)
  }
  return (
    <AnimatePresence>
      {open && (
        <div className="fixed inset-0 z-[75]">
          <motion.div className="absolute inset-0 bg-black/50" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease }} onClick={onClose} />
          <motion.div
            role="dialog"
            aria-label="Chats"
            className="glass-strong absolute inset-y-0 left-0 flex w-[min(320px,86vw)] flex-col overflow-hidden rounded-r-[26px] border-l-0 pt-[var(--sat)] pb-[var(--sab)] shadow-[var(--shadow-pop)]"
            initial={{ x: '-100%' }}
            animate={{ x: 0 }}
            exit={{ x: '-100%' }}
            transition={{ type: 'spring', stiffness: 360, damping: 38, mass: 0.9 }}
            drag="x"
            dragConstraints={{ left: 0, right: 0 }}
            dragElastic={{ left: 0.9, right: 0.02 }}
            onDragEnd={(_, info) => {
              if (info.offset.x < -80 || info.velocity.x < -500) onClose()
            }}
          >
            <div className="flex h-[var(--topbar)] shrink-0 items-center gap-2 pr-3 pl-5">
              <span className="flex-1 text-[16px] font-semibold tracking-tight">Chats</span>
              <IconButton
                label="Search"
                variant="secondary"
                size="lg"
                className="size-9 [&>svg]:size-[17px]"
                onClick={() => {
                  onClose()
                  onSearch()
                }}
              >
                <Search />
              </IconButton>
            </div>
            <div className="shrink-0 px-3 pb-2">
              <Button variant="primary" className="h-10 w-full rounded-xl" icon={<Plus className="size-4" />} onClick={() => go('/')}>
                New chat
              </Button>
            </div>
            {/* Rows sized for thumbs; the list itself is the desktop's (`ChatList`). */}
            <div className="scroll-fade min-h-0 flex-1 overflow-y-auto px-2 py-1 [&_a]:h-10 [&_a]:rounded-xl [&_a]:px-3 [&_a]:text-[13.5px]">
              <ChatList onOpen={onClose} />
            </div>
            <div className="flex shrink-0 items-center gap-2 border-t border-line px-3 pt-2.5 pb-3">
              <button onClick={() => go('/settings')} className="clay-ghost flex min-w-0 flex-1 items-center gap-2.5 rounded-2xl p-1.5 pr-2 text-left">
                <Avatar src={avatar ? fileUrl(avatar.path) : undefined} name={settings?.userName} size={34} blur={avatarNsfw.blur} />
                <span className="min-w-0">
                  <span className="block truncate text-[13.5px] font-semibold">{settings?.userName || 'You'}</span>
                  <span className="block truncate text-[11.5px] text-fg-3">Profile & settings</span>
                </span>
              </button>
              <IconButton label={comfy.label} variant="secondary" size="lg" className="relative size-10 [&>svg]:size-[17px]" onClick={() => go('/settings?tab=gpus')}>
                <Cpu />
                <span className="phone-led" data-state={comfy.state} />
              </IconButton>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  )
}
