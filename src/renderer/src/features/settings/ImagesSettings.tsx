// Settings → Images: the image model and its settings (checkpoint, LoRAs, sampling, size, hires fix…) for each kind
// of picture Stitch makes for you. Each one is also changeable where it's made; stories keep their own.
import { ImageIcon } from 'lucide-react'
import type { ImageUse } from '@shared/types'
import { ImageUseButton } from '@/components/image-settings'
import { IMAGE_USES } from '@/lib/image-settings'
import { SectionTitle } from '@/components/ui/misc'

const ORDER: ImageUse[] = ['chat', 'edits', 'portraits', 'sheets', 'locations', 'director', 'covers', 'artwork', 'avatar']

export function ImagesSettings(): React.JSX.Element {
  return (
    <div className="space-y-6">
      <div>
        <SectionTitle icon={<ImageIcon />}>Images</SectionTitle>
        <p className="mt-1 text-[12.5px] leading-relaxed text-fg-3">
          The model each kind of picture is made with, and every one of its settings — checkpoint, LoRAs, sampling, size, hires fix. You can change each one where it’s made too. A story’s stills have their own, in the story’s side panel → AI models.
        </p>
      </div>
      <div className="space-y-2.5">
        {ORDER.map((use) => (
          <div key={use} className="flex items-center gap-4 rounded-2xl border border-line px-4 py-3 max-md:flex-col max-md:items-stretch max-md:gap-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold text-fg">{IMAGE_USES[use].label}</div>
              <div className="mt-0.5 text-[11.5px] leading-snug text-fg-3">{IMAGE_USES[use].help}</div>
            </div>
            <ImageUseButton use={use} className="w-[300px] shrink-0 max-md:w-full" />
          </div>
        ))}
      </div>
    </div>
  )
}
