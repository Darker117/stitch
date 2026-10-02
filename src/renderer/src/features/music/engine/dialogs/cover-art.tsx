// Artwork: paint new artwork with the image model (the text model writes the prompt from the song, plus your idea),
// pick an image from the library, upload one, or remove it. A painting attaches itself when it's done.
import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Library, Music2, Paintbrush, Trash2, Upload } from 'lucide-react'
import { errorText, thumbUrl } from '@/lib/api'
import { spring } from '@/lib/motion'
import { db, useDoc } from '@/stores/db'
import { isActive, useGen } from '@/stores/gen'
import { toast } from '@/stores/toast'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Dialog } from '@/components/ui/overlay'
import { ProgressRing } from '@/components/ui/misc'
import { AssetPicker, pickAndImport } from '@/components/media'
import { ImageUseButton } from '@/components/image-settings'
import { paintCoverArt } from '../create'
import type { ActionDialogProps } from './common'
import { NsfwVeil, useAssetNsfw } from '@/components/nsfw'

export function CoverArtDialog({ open, song, onClose }: ActionDialogProps): React.JSX.Element {
  const cover = useDoc('assets', song.coverAssetId)
  const nsfw = useAssetNsfw(cover)
  const job = useGen((s) => (song.coverJobId ? s.jobs[song.coverJobId] : undefined))
  const painting = !!job && isActive(job)
  const [idea, setIdea] = useState('')
  const [busy, setBusy] = useState(false)
  const [picker, setPicker] = useState(false)
  const set = (id: string | undefined): Promise<void> => db.patch('songs', song.id, { coverAssetId: id, updatedAt: Date.now() })
  const paint = async (): Promise<void> => {
    setBusy(true)
    try {
      const j = await paintCoverArt(song, idea.trim() || undefined)
      if (j) toast.info('Painting artwork', song.title)
    } catch (err) {
      toast.error('Couldn’t paint artwork', errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <>
      <Dialog open={open} onOpenChange={(o) => !o && onClose()} title="Artwork" width={520}>
        <div className="flex flex-col gap-4 p-5 max-md:p-4">
          <div className="relative mx-auto aspect-square w-full max-w-[300px] overflow-hidden rounded-2xl bg-grad-soft ring-1 ring-line">
            <AnimatePresence mode="wait">
              {painting && job?.preview ? (
                <motion.img key="preview" src={job.preview} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="size-full object-cover blur-[1px]" />
              ) : cover ? (
                <motion.div key={cover.id} initial={{ opacity: 0, scale: 1.02 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={spring} className="absolute inset-0">
                  <NsfwVeil state={nsfw} className="absolute inset-0">
                    <img src={thumbUrl(cover.path, 720)} alt="" className="size-full object-cover" />
                  </NsfwVeil>
                </motion.div>
              ) : (
                <motion.div key="none" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="grid size-full place-items-center">
                  <Music2 className="size-10 text-fg-3" />
                </motion.div>
              )}
            </AnimatePresence>
            {painting && (
              <div className="absolute inset-0 grid place-items-center bg-black/30 backdrop-blur-[2px]">
                <div className="flex flex-col items-center gap-2 text-[12px] font-medium text-white">
                  <ProgressRing value={job?.progress?.max ? job.progress.value / job.progress.max : undefined} size={40} />
                  Painting…
                </div>
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Input value={idea} onChange={(e) => setIdea(e.target.value)} placeholder="Describe the art (optional)" className="flex-1" onKeyDown={(e) => e.key === 'Enter' && void paint()} />
            <ImageUseButton use="artwork" title="Artwork model & settings" icon />
            <Button variant="primary" icon={<Paintbrush className="size-3.5" />} loading={busy} disabled={painting} onClick={() => void paint()}>
              Paint
            </Button>
          </div>
          <div className="grid grid-cols-3 gap-2 max-md:grid-cols-1">
            <Button variant="secondary" icon={<Library className="size-3.5" />} onClick={() => setPicker(true)}>
              Library
            </Button>
            <Button
              variant="secondary"
              icon={<Upload className="size-3.5" />}
              onClick={async () => {
                const [a] = await pickAndImport('image')
                if (a) await set(a.id)
              }}
            >
              Upload
            </Button>
            <Button variant="ghost" icon={<Trash2 className="size-3.5" />} disabled={!cover} onClick={() => void set(undefined)}>
              Remove
            </Button>
          </div>
        </div>
      </Dialog>
      <AssetPicker open={picker} onClose={() => setPicker(false)} kinds={['image']} title="Choose artwork" onPick={(list) => list[0] && void set(list[0].id)} />
    </>
  )
}

